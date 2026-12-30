import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { Hono, type Context } from "hono";
import type { AdapterRegistry } from "../adapters/registry.js";
import {
  accessLoginUrl,
  accessLogoutUrl,
  checkAccessDetail,
  type AccessConfig,
  type JwksResolver,
} from "../auth/access.js";
import type { AdminEventHub, AdminSnapshotEvent } from "../core/admin-events.js";
import { REQUEST_KINDS, REQUEST_OUTCOMES, type RequestMonitor } from "../core/request-monitor.js";
import type { GatewayRouter } from "../core/router.js";
import { isAllowedWorkerUrl, WorkerClient, WorkerClientError } from "../core/worker-client.js";
import { constantTimeEqual } from "../crypto/aes.js";
import {
  sha256Hex,
  toBotPublicView,
  toWorkerPublicView,
  type GatewayRepository,
} from "../db/repositories.js";
import {
  normalizePrefix,
  parseScenes,
  supportsScene,
  VALID_INBOUND_MODES,
  VALID_PLATFORMS,
  validateManifest,
  type InboundMode,
  type Platform,
} from "../protocol/types.js";

const VALID_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const SESSION_COOKIE = "gw_admin_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const MAX_TRACKED_LOGIN_IPS = 1000;
const DEFAULT_SSE_HEARTBEAT_MS = 25_000;

const SSE_ENCODER = new TextEncoder();
const SSE_PING_FRAME = SSE_ENCODER.encode(": ping\n\n");

function formatSseSnapshot(event: AdminSnapshotEvent): Uint8Array {
  return SSE_ENCODER.encode(`event: snapshot\nid: ${event.version}\ndata: ${JSON.stringify(event)}\n\n`);
}

type AdminAuthState =
  | { kind: "bearer" }
  | { kind: "session"; tokenHash: string; sessionKey: string }
  | { kind: "access"; expiresAtMs: number; sessionKey: string };

type AdminVariables = {
  adminAuth?: AdminAuthState;
};

const ADMIN_CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "connect-src 'self'",
  "font-src 'self' https://fonts.gstatic.com",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
].join("; ");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".js", ".mjs", ".css", ".svg", ".json"]);
const MIN_COMPRESS_BYTES = 1024;
const MAX_STATIC_CACHE_ENTRIES = 64;

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
type ContentEncoding = "br" | "gzip";

interface CachedStaticAsset {
  mtimeMs: number;
  size: number;
  body: Buffer;
  contentType: string;
  compressible: boolean;
  encoded: Partial<Record<ContentEncoding, Promise<Buffer>>>;
}

const staticAssetCache = new Map<string, CachedStaticAsset>();

function preferredEncoding(header: string | null): ContentEncoding | null {
  if (!header) return null;
  const weights = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name, parameter] = part.trim().split(/\s*;\s*/);
    const weight = parameter === undefined ? 1 : Number(parameter.replace(/^q\s*=\s*/, ""));
    weights.set(name, weight >= 0 && weight <= 1 ? weight : 0);
  }
  const fallback = weights.get("*") ?? 0;
  const br = weights.get("br") ?? fallback;
  const gzipWeight = weights.get("gzip") ?? fallback;
  const best = Math.max(br, gzipWeight);
  if (best <= 0 || (weights.get("identity") ?? 0) > best) return null;
  return br >= gzipWeight ? "br" : "gzip";
}

interface AdminRoutesDeps {
  repo: GatewayRepository;
  adapters: AdapterRegistry;
  workerClient: WorkerClient;
  gatewayRouter: GatewayRouter;
  adminEvents: AdminEventHub;
  requestMonitor: RequestMonitor;
  adminSecret: string;
  publicBaseUrl: string | null;
  allowPrivateWorkerUrls: boolean;
  access?: AccessConfig;
  accessJwks?: JwksResolver;
  sseHeartbeatMs?: number;
}

function resolveAdminUiDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../admin-ui"),
    resolve(here, "../../dist/admin-ui"),
    resolve(process.cwd(), "dist/admin-ui"),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.html"))) return dir;
  }
  return null;
}

function readStaticAsset(baseDir: string, relativePath: string): CachedStaticAsset | null {
  const target = resolve(baseDir, relativePath);
  if (target !== baseDir && !target.startsWith(`${baseDir}${sep}`)) return null;
  if (!existsSync(target)) return null;
  const stats = statSync(target);
  if (!stats.isFile()) return null;

  const cached = staticAssetCache.get(target);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached;
  }

  const ext = extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const body = readFileSync(target);
  const entry: CachedStaticAsset = {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    body,
    contentType,
    encoded: {},
    compressible: COMPRESSIBLE_EXTS.has(ext) && body.length >= MIN_COMPRESS_BYTES,
  };
  if (!cached && staticAssetCache.size >= MAX_STATIC_CACHE_ENTRIES) {
    const oldest = staticAssetCache.keys().next().value;
    if (oldest) staticAssetCache.delete(oldest);
  }
  staticAssetCache.set(target, entry);
  return entry;
}

async function buildStaticResponse(
  req: Request,
  asset: CachedStaticAsset,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": asset.contentType,
    ...extraHeaders,
  };
  let body = asset.body;
  if (asset.compressible) {
    headers.vary = "Accept-Encoding";
    const encoding = preferredEncoding(req.headers.get("accept-encoding"));
    if (encoding) {
      // Share in-flight work without blocking the gateway event loop on a cold cache.
      let compressed = asset.encoded[encoding];
      if (!compressed) {
        compressed = encoding === "br"
          ? compressBrotli(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
          : compressGzip(body);
        asset.encoded[encoding] = compressed;
      }
      try {
        body = await compressed;
        headers["content-encoding"] = encoding;
      } catch {
        if (asset.encoded[encoding] === compressed) delete asset.encoded[encoding];
      }
    }
  }
  return new Response(new Uint8Array(body), { headers });
}

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) {
      return trimmed.slice(name.length + 1);
    }
  }
  return null;
}

function isHttpsRequest(req: Request, publicBaseUrl: string | null): boolean {
  if (publicBaseUrl?.startsWith("https://")) return true;
  if (req.headers.get("x-forwarded-proto") === "https") return true;
  return new URL(req.url).protocol === "https:";
}

function buildSessionCookie(value: string, maxAgeSec: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${value}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

function hasValidOrigin(req: Request, publicBaseUrl: string | null): boolean {
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const requestOrigin = new URL(req.url).origin;
  return origin === requestOrigin || (publicBaseUrl !== null && origin === new URL(publicBaseUrl).origin);
}

function resolveClientIp(req: Request): string {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((item) => item.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "unknown";
}

function renderAccessStatusPage(opts: {
  title: string;
  code: string;
  heading: string;
  body: string;
  tone: "error" | "warn";
  actionHref?: string;
  actionLabel?: string;
}): string {
  const accentBg = opts.tone === "error" ? "light-dark(#ffdad6,#93000a)" : "light-dark(#ffddb4,#663d00)";
  const accentFg = opts.tone === "error" ? "light-dark(#410002,#ffdad6)" : "light-dark(#2a1800,#ffddb4)";
  const iconSvg = opts.tone === "error"
    ? `<path fill="currentColor" d="M12 2 4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3Zm1 14h-2v-2h2v2Zm0-4h-2V7h2v5Z"/>`
    : `<path fill="currentColor" d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96ZM13 17h-2v-2h2v2Zm0-4h-2V9h2v4Z"/>`;
  const actionHtml = opts.actionHref && opts.actionLabel
    ? `<a class="btn" href="${opts.actionHref}">${opts.actionLabel}</a>`
    : `<a class="btn" href="/admin">重新加载</a>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${opts.title} · Bot Gateway</title><style>:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;font-family:"Roboto Flex","Noto Sans SC",system-ui,-apple-system,sans-serif;background:light-dark(#f4f2fc,#12131a);color:light-dark(#1b1b21,#e4e1ec)}.card{width:min(460px,100%);padding:36px 32px;border-radius:32px;background:light-dark(#ffffff,#1e1f28);border:1px solid light-dark(#e3e0ee,#313241);box-shadow:0 20px 56px rgba(0,0,0,.14);display:grid;justify-items:center;text-align:center;gap:14px}.badge{width:64px;height:64px;border-radius:22px;display:grid;place-items:center;background:${accentBg};color:${accentFg}}.code{font-size:12px;font-weight:700;letter-spacing:.1em;padding:4px 12px;border-radius:999px;background:light-dark(#ece9f8,#2a2b38);color:light-dark(#5b52d6,#c5bfff)}h1{margin:4px 0 0;font-size:24px;font-weight:700;letter-spacing:-.02em}p{margin:0;font-size:14px;line-height:1.7;color:light-dark(#464652,#c7c5d3)}.btn{display:inline-flex;align-items:center;justify-content:center;margin-top:10px;min-height:44px;padding:0 24px;border-radius:999px;background:light-dark(#5b52d6,#c5bfff);color:light-dark(#ffffff,#261b8d);font-weight:600;font-size:14px;text-decoration:none;transition:transform .25s cubic-bezier(.42,1.67,.21,.9),border-radius .25s}.btn:active{transform:scale(.97);border-radius:14px}</style></head><body><main class="card"><div class="badge" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24">${iconSvg}</svg></div><span class="code">${opts.code}</span><h1>${opts.heading}</h1><p>${opts.body}</p>${actionHtml}</main></body></html>`;
}

export function createAdminRoutes(deps: AdminRoutesDeps) {
  const router = new Hono<{ Variables: AdminVariables }>();
  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  function pruneLoginFailures(now: number) {
    for (const [key, entry] of loginFailures) {
      if (entry.resetAt <= now) loginFailures.delete(key);
    }
    while (loginFailures.size >= MAX_TRACKED_LOGIN_IPS) {
      const oldest = loginFailures.keys().next().value;
      if (!oldest) break;
      loginFailures.delete(oldest);
    }
  }

  const serveIndex = (c: Context<{ Variables: AdminVariables }>) => {
    const uiDir = resolveAdminUiDir();
    const asset = uiDir ? readStaticAsset(uiDir, "index.html") : null;
    if (!asset) {
      return new Response("Admin UI not built. Run `pnpm build` first.", { status: 503 });
    }
    return buildStaticResponse(c.req.raw, asset, {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy": ADMIN_CSP,
    });
  };

  const accessGuard = async (c: Context<{ Variables: AdminVariables }>, next: () => Promise<void>) => {
    if (!deps.access) {
      await next();
      return;
    }
    const check = await checkAccessDetail(c.req.raw, deps.access, deps.accessJwks);
    if (check.status === "email-denied") {
      const pathname = new URL(c.req.url).pathname;
      if (pathname === "/admin" || pathname === "/admin/") {
        const logoutUrl = accessLogoutUrl(c.req.raw, deps.publicBaseUrl);
        return new Response(
          renderAccessStatusPage({
            title: "无权访问",
            code: "403 · ACCESS FORBIDDEN",
            heading: "当前账号无权访问",
            body: "你已通过 Cloudflare Access 登录，但当前邮箱不在网关允许列表中。请切换授权账号后再试。",
            tone: "error",
            actionHref: logoutUrl,
            actionLabel: "退出并切换账号",
          }),
          { status: 403, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "content-security-policy": ADMIN_CSP } },
        );
      }
      return Response.json(
        { error: "当前 Access 账号不在允许访问的邮箱列表中。", code: "ACCESS_FORBIDDEN" },
        { status: 403, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
      );
    }
    if (check.status === "unavailable") {
      const pathname = new URL(c.req.url).pathname;
      if (pathname === "/admin" || pathname === "/admin/") {
        return new Response(
          renderAccessStatusPage({
            title: "认证服务暂不可用",
            code: "503 · ACCESS UNAVAILABLE",
            heading: "认证服务暂时不可用",
            body: "网关暂时无法连接 Cloudflare Access 公钥服务（JWKS），请稍后刷新重试。",
            tone: "warn",
          }),
          { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "content-security-policy": ADMIN_CSP } },
        );
      }
      return Response.json(
        { error: "Access 验证服务暂时不可用，请稍后重试", code: "ACCESS_UNAVAILABLE" },
        { status: 503, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
      );
    }
    if (check.status !== "ok") {
      const loginUrl = accessLoginUrl(deps.access, c.req.raw, deps.publicBaseUrl);
      const pathname = new URL(c.req.url).pathname;
      if (pathname === "/admin" || pathname === "/admin/") {
        return new Response(null, {
          status: 302,
          headers: { location: loginUrl, "cache-control": "no-store" },
        });
      }
      return Response.json(
        { error: "Unauthorized", code: "AUTH_REQUIRED", loginUrl },
        { status: 401, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
      );
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && !hasValidOrigin(c.req.raw, deps.publicBaseUrl)) {
      return c.json({ error: "Invalid origin" }, 403);
    }
    c.set("adminAuth", { kind: "access", expiresAtMs: check.expiresAtMs, sessionKey: check.sessionKey });
    await next();
  };
  router.use("/admin/*", accessGuard);

  router.get("/admin", serveIndex);
  router.get("/admin/", serveIndex);
  router.get("/admin/favicon.svg", (c) => {
    const uiDir = resolveAdminUiDir();
    const asset = uiDir ? readStaticAsset(uiDir, "favicon.svg") : null;
    if (!asset) return new Response("Not Found", { status: 404 });
    return buildStaticResponse(c.req.raw, asset, {
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
  });

  router.get("/admin/_astro/*", (c) => {
    const uiDir = resolveAdminUiDir();
    if (!uiDir) return new Response("Not Found", { status: 404 });
    const rawPath = new URL(c.req.url).pathname.slice("/admin/".length);
    let relPath: string;
    try { relPath = decodeURIComponent(rawPath); } catch { return new Response("Bad Request", { status: 400 }); }
    const asset = readStaticAsset(uiDir, relPath);
    if (!asset) return new Response("Not Found", { status: 404 });
    return buildStaticResponse(c.req.raw, asset, {
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    });
  });

  router.post("/admin/login", async (c) => {
    if (deps.access) {
      return c.json({ error: "Password login is disabled in Cloudflare Access mode", code: "ACCESS_ONLY" }, 404);
    }
    if (!hasValidOrigin(c.req.raw, deps.publicBaseUrl)) {
      return c.json({ error: "Invalid origin" }, 403);
    }
    const clientIp = resolveClientIp(c.req.raw);
    const now = Date.now();
    const record = loginFailures.get(clientIp);
    if (record && record.resetAt > now && record.count >= LOGIN_MAX_FAILURES) {
      return c.json({ error: "尝试过于频繁，请稍后再试" }, 429);
    }

    let body: { secret?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const supplied = typeof body.secret === "string" ? body.secret.trim() : "";

    if (!supplied || !constantTimeEqual(supplied, deps.adminSecret)) {
      pruneLoginFailures(now);
      const nextCount = record && record.resetAt > now ? record.count + 1 : 1;
      loginFailures.set(clientIp, {
        count: nextCount,
        resetAt: record && record.resetAt > now ? record.resetAt : now + LOGIN_WINDOW_MS,
      });
      return c.json({ error: "ADMIN_SECRET 无效" }, 401);
    }

    loginFailures.delete(clientIp);
    const rawToken = randomBytes(32).toString("hex");
    deps.repo.createAdminSession(sha256Hex(rawToken), now + SESSION_TTL_MS, now);
    const secure = isHttpsRequest(c.req.raw, deps.publicBaseUrl);
    return Response.json(
      { ok: true },
      {
        headers: {
          "set-cookie": buildSessionCookie(rawToken, SESSION_TTL_MS / 1000, secure),
          "cache-control": "no-store",
        },
      },
    );
  });

  router.post("/admin/logout", (c) => {
    if (!hasValidOrigin(c.req.raw, deps.publicBaseUrl)) {
      return c.json({ error: "Invalid origin" }, 403);
    }
    if (deps.access) {
      const auth = c.get("adminAuth");
      if (auth?.kind === "access") {
        deps.adminEvents.revokeSession(auth.sessionKey, auth.expiresAtMs);
      }
    }
    const cookieToken = parseCookie(c.req.header("cookie"), SESSION_COOKIE);
    if (cookieToken && /^[a-f0-9]{64}$/.test(cookieToken)) {
      const tokenHash = sha256Hex(cookieToken);
      deps.repo.deleteAdminSession(tokenHash);
      deps.adminEvents.closeSession(`session:${tokenHash}`);
    }
    const secure = isHttpsRequest(c.req.raw, deps.publicBaseUrl);
    const headers = new Headers({
      "set-cookie": buildSessionCookie("", 0, secure),
      "cache-control": "no-store",
    });
    return Response.json(
      { ok: true, ...(deps.access ? { redirectTo: accessLogoutUrl(c.req.raw, deps.publicBaseUrl) } : {}) },
      { headers },
    );
  });

  const api = new Hono<{ Variables: AdminVariables }>();
  api.use("*", async (c, next) => {
    if (deps.access) {
      await next();
      return;
    }
    const header = c.req.header("authorization") ?? "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    const supplied = match?.[1]?.trim() ?? "";
    const bearerOk = Boolean(supplied && constantTimeEqual(supplied, deps.adminSecret));

    if (bearerOk) {
      c.set("adminAuth", { kind: "bearer" });
    } else {
      const cookieToken = parseCookie(c.req.header("cookie"), SESSION_COOKIE);
      const tokenHash = cookieToken && /^[a-f0-9]{64}$/.test(cookieToken) ? sha256Hex(cookieToken) : null;
      const cookieOk = Boolean(tokenHash && deps.repo.hasValidAdminSession(tokenHash));
      if (!cookieOk || !tokenHash) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      if (c.req.method !== "GET" && c.req.method !== "HEAD" && !hasValidOrigin(c.req.raw, deps.publicBaseUrl)) {
        return c.json({ error: "Invalid origin" }, 403);
      }
      c.set("adminAuth", { kind: "session", tokenHash, sessionKey: `session:${tokenHash}` });
    }
    await next();
  });

  api.get("/session", (c) => c.json({
    authenticated: true,
    publicBaseUrl: deps.publicBaseUrl,
    authMode: deps.access ? "access" : "password",
    platforms: deps.adapters.listPlatforms(),
  }));

  api.get("/requests", (c) => {
    c.header("cache-control", "no-store");
    const { kind, requestId, platform, botId, workerId, outcome, operation, errorsOnly, hours, cursor } = c.req.query();
    if (requestId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)) {
      return c.json({ error: "Invalid request ID" }, 400);
    }
    try {
      return c.json(deps.requestMonitor.snapshot({
        kind: REQUEST_KINDS.find((value) => value === kind),
        requestId: requestId?.toLowerCase() || undefined,
        platform: [...VALID_PLATFORMS].find((value) => value === platform),
        botId: botId || undefined,
        workerId: workerId || undefined,
        outcome: REQUEST_OUTCOMES.find((value) => value === outcome),
        operation: operation || undefined,
        errorsOnly: errorsOnly === "1",
        hours: Number(hours),
        cursor,
      }));
    } catch {
      return c.json({ error: "Request history is temporarily unavailable" }, 503);
    }
  });

  api.get("/events", (c) => {
    if (!hasValidOrigin(c.req.raw, deps.publicBaseUrl)) {
      return c.json({ error: "Invalid origin" }, 403);
    }
    const auth = c.get("adminAuth");
    if (!auth) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const isStillAuthorized = (): boolean => {
      try {
        if (auth.kind === "session") {
          return deps.repo.hasValidAdminSession(auth.tokenHash);
        }
        if (auth.kind === "access") {
          return Date.now() < auth.expiresAtMs && !deps.adminEvents.isSessionRevoked(auth.sessionKey);
        }
        return true;
      } catch {
        return false;
      }
    };
    if (!isStillAuthorized()) {
      if (deps.access) {
        const loginUrl = accessLoginUrl(deps.access, c.req.raw, deps.publicBaseUrl);
        return Response.json(
          { error: "Unauthorized", code: "AUTH_REQUIRED", loginUrl },
          { status: 401, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
        );
      }
      return c.json({ error: "Unauthorized" }, 401);
    }

    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        fn();
      }
      c.req.raw.signal.removeEventListener("abort", cleanup);
      if (controller) {
        const ctrl = controller;
        controller = null;
        try {
          ctrl.close();
        } catch {
          // Stream already closed or cancelled.
        }
      }
    };

    const enqueueBytes = (bytes: Uint8Array) => {
      if (closed || !controller) return;
      if (!isStillAuthorized()) {
        cleanup();
        return;
      }
      try {
        controller.enqueue(bytes);
      } catch {
        cleanup();
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        controller = ctrl;
      },
      cancel() {
        controller = null;
        cleanup();
      },
    });

    unsubscribe = deps.adminEvents.subscribe({
      ...(auth.kind !== "bearer" ? { sessionKey: auth.sessionKey } : {}),
      send: (event) => enqueueBytes(formatSseSnapshot(event)),
      close: cleanup,
    });

    if (!unsubscribe) {
      cleanup();
      return c.json({ error: "Too many active event streams" }, 429, { "retry-after": "5" });
    }

    if (c.req.raw.signal.aborted) {
      cleanup();
    } else {
      c.req.raw.signal.addEventListener("abort", cleanup, { once: true });
      try {
        enqueueBytes(formatSseSnapshot(deps.adminEvents.snapshot("initial")));
      } catch {
        cleanup();
      }
      if (!closed) {
        const heartbeatMs = deps.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
        heartbeatTimer = setInterval(() => {
          enqueueBytes(SSE_PING_FRAME);
        }, heartbeatMs);
        heartbeatTimer.unref?.();
      }
    }

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store, no-transform",
        "x-accel-buffering": "no",
        "x-content-type-options": "nosniff",
      },
    });
  });

  // --- Bots (Agents) ---

  api.get("/bots", (c) => c.json({ bots: deps.repo.listBots() }));

  api.post("/bots", async (c) => {
    let body: {
      id?: unknown;
      platform?: unknown;
      label?: unknown;
      credentials?: unknown;
      enabled?: unknown;
    };
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const platform = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "";
    if (!VALID_ID.test(id) || !VALID_PLATFORMS.has(platform as Platform)) {
      return c.json({ error: "Invalid bot id or unsupported platform" }, 400);
    }
    if (deps.repo.getBot(id)) {
      return c.json({ error: `Bot "${id}" already exists` }, 409);
    }

    const adapter = deps.adapters.get(platform as Platform);
    let credentials;
    try {
      credentials = adapter.validateCredentials(body.credentials);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "Invalid credentials" }, 400);
    }

    const saved = deps.repo.upsertBot({
      id,
      platform: platform as Platform,
      label: typeof body.label === "string" ? body.label.trim() || null : null,
      credentials,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    });
    return c.json({ bot: toBotPublicView(saved) }, 201);
  });

  api.patch("/bots/:id", async (c) => {
    const existing = deps.repo.getBot(c.req.param("id"));
    if (!existing) return c.json({ error: "Bot not found" }, 404);

    let body: { label?: unknown; credentials?: unknown; enabled?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }

    let credentials = existing.credentials;
    if (body.credentials !== undefined) {
      const adapter = deps.adapters.get(existing.platform);
      try {
        credentials = adapter.validateCredentials(body.credentials, existing.credentials);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : "Invalid credentials" }, 400);
      }
    }

    const updated = deps.repo.updateBot(existing.id, {
      ...(body.label !== undefined ? { label: typeof body.label === "string" ? body.label.trim() || null : null } : {}),
      ...(body.credentials !== undefined ? { credentials } : {}),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    });
    if (!updated) return c.json({ error: "Bot not found" }, 404);
    return c.json({ bot: toBotPublicView(updated) });
  });

  api.delete("/bots/:id", (c) => {
    const removed = deps.repo.deleteBot(c.req.param("id"));
    return removed ? c.json({ ok: true }) : c.json({ error: "Bot not found" }, 404);
  });

  api.get("/bots/:id/routes", (c) => {
    const bot = deps.repo.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "Bot not found" }, 404);
    return c.json(deps.gatewayRouter.getRoutingPreview(bot.id));
  });

  api.post("/bots/:id/sync", async (c) => {
    const bot = deps.repo.getBot(c.req.param("id"));
    if (!bot) return c.json({ error: "Bot not found" }, 404);
    const adapter = deps.adapters.get(bot.platform);
    if (!adapter.syncPlatformConfig) {
      return c.json({ error: `平台 ${bot.platform} 不支持远程 Webhook/菜单同步，请在对应开发者后台手动配置回调地址。` }, 400);
    }
    try {
      const previewC2C = deps.gatewayRouter.getRoutingPreview(bot.id, "c2c");
      const previewGroup = deps.gatewayRouter.getRoutingPreview(bot.id, "group");
      const mergedCommands = new Map<string, string>();
      for (const item of [...previewC2C.platformCommands, ...previewGroup.platformCommands]) {
        if (!mergedCommands.has(item.command)) mergedCommands.set(item.command, item.description);
      }
      const result = await adapter.syncPlatformConfig(bot, {
        publicBaseUrl: deps.publicBaseUrl,
        commands: [...mergedCommands.entries()].map(([command, description]) => ({ command, description })),
        sceneCommands: {
          c2c: previewC2C.platformCommands,
          group: previewGroup.platformCommands,
        },
      });
      let writebackSkipped = false;
      if (result.updatedCredentials) {
        // Guard against overwriting credentials rotated/edited while sync was in flight.
        const freshBot = deps.repo.getBot(bot.id);
        if (
          freshBot &&
          freshBot.platform === bot.platform &&
          JSON.stringify(freshBot.credentials) === JSON.stringify(bot.credentials)
        ) {
          deps.repo.updateBot(bot.id, { credentials: result.updatedCredentials });
        } else {
          writebackSkipped = true;
        }
      }
      const detailParts = [
        ...(result.detail ? [result.detail] : []),
        ...(writebackSkipped ? ["同步期间 Bot 凭据已变更，已跳过用户名回写以避免覆盖新凭据，请重新点击同步。"] : []),
      ];
      return c.json({
        ok: true,
        webhookSynced: result.webhookSynced,
        commandsSynced: result.commandsSynced,
        ...(result.privacyEnabled !== undefined ? { privacyEnabled: result.privacyEnabled } : {}),
        ...(detailParts.length > 0 ? { detail: detailParts.join(" ") } : {}),
      });
    } catch (error) {
      return c.json({
        ok: false,
        error: error instanceof Error ? error.message : "平台配置同步失败",
      }, 502);
    }
  });

  // --- Workers (Providers) ---

  api.get("/workers", (c) => c.json({ workers: deps.repo.listWorkers() }));

  api.post("/workers", async (c) => {
    let body: {
      id?: unknown;
      name?: unknown;
      description?: unknown;
      endpointUrl?: unknown;
      signingSecret?: unknown;
      manifest?: unknown;
      enabled?: unknown;
    };
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!VALID_ID.test(id) || !name) {
      return c.json({ error: "Invalid worker id or name" }, 400);
    }
    if (deps.repo.getWorker(id)) {
      return c.json({ error: `Worker "${id}" already exists` }, 409);
    }

    let endpointUrl: string | null = null;
    if (typeof body.endpointUrl === "string" && body.endpointUrl.trim()) {
      const candidate = body.endpointUrl.trim();
      if (!isAllowedWorkerUrl(candidate, deps.allowPrivateWorkerUrls)) {
        return c.json({ error: "Invalid endpointUrl (requires public https:// URL)" }, 400);
      }
      endpointUrl = candidate;
    }

    let manifest = null;
    if (body.manifest !== undefined && body.manifest !== null) {
      manifest = validateManifest(body.manifest);
      if (!manifest) return c.json({ error: "Invalid manifest payload" }, 400);
    }

    const created = deps.repo.createWorker({
      id,
      name,
      description: typeof body.description === "string" ? body.description.trim() || null : null,
      endpointUrl,
      signingSecret: typeof body.signingSecret === "string" && body.signingSecret.trim()
        ? body.signingSecret.trim()
        : undefined,
      manifest,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    });

    return c.json({
      worker: toWorkerPublicView(created.worker),
      credentials: {
        apiToken: created.apiToken,
        signingSecret: created.signingSecret,
      },
    }, 201);
  });

  api.patch("/workers/:id", async (c) => {
    const existing = deps.repo.getWorker(c.req.param("id"));
    if (!existing) return c.json({ error: "Worker not found" }, 404);

    let body: {
      name?: unknown;
      description?: unknown;
      endpointUrl?: unknown;
      signingSecret?: unknown;
      manifest?: unknown;
      enabled?: unknown;
    };
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }

    let nextEndpoint: string | null | undefined;
    if (body.endpointUrl !== undefined) {
      if (body.endpointUrl === null || (typeof body.endpointUrl === "string" && !body.endpointUrl.trim())) {
        nextEndpoint = null;
      } else if (typeof body.endpointUrl === "string" && isAllowedWorkerUrl(body.endpointUrl.trim(), deps.allowPrivateWorkerUrls)) {
        nextEndpoint = body.endpointUrl.trim();
      } else {
        return c.json({ error: "Invalid endpointUrl (requires public https:// URL)" }, 400);
      }
    }

    let nextManifest = undefined;
    if (body.manifest !== undefined) {
      if (body.manifest === null) {
        nextManifest = null;
      } else {
        const parsed = validateManifest(body.manifest);
        if (!parsed) return c.json({ error: "Invalid manifest payload" }, 400);
        nextManifest = parsed;
      }
    }

    const updated = deps.repo.updateWorker(existing.id, {
      ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
      ...(body.description !== undefined ? { description: typeof body.description === "string" ? body.description.trim() || null : null } : {}),
      ...(nextEndpoint !== undefined ? { endpointUrl: nextEndpoint } : {}),
      ...(typeof body.signingSecret === "string" && body.signingSecret.trim() ? { signingSecret: body.signingSecret.trim() } : {}),
      ...(nextManifest !== undefined ? { manifest: nextManifest } : {}),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    });
    if (!updated) return c.json({ error: "Worker not found" }, 404);
    return c.json({ worker: toWorkerPublicView(updated) });
  });

  api.post("/workers/:id/rotate-token", (c) => {
    const rotated = deps.repo.rotateWorkerApiToken(c.req.param("id"));
    if (!rotated) return c.json({ error: "Worker not found" }, 404);
    return c.json({
      worker: toWorkerPublicView(rotated.worker),
      apiToken: rotated.apiToken,
    });
  });

  api.post("/workers/:id/ping", async (c) => {
    const worker = deps.repo.getWorker(c.req.param("id"));
    if (!worker) return c.json({ error: "Worker not found" }, 404);
    if (!worker.endpointUrl) {
      return c.json({ ok: false, message: "该 Worker 未配置 endpointUrl（仅主动推送模式）。" }, 400);
    }
    try {
      const result = await deps.workerClient.ping(worker);
      const updated = result.manifest !== undefined
        ? deps.repo.updateWorker(worker.id, {
            manifest: result.manifest,
            ...(result.description && !worker.description ? { description: result.description } : {}),
          })
        : worker;
      const effectiveManifest = updated?.manifest ?? worker.manifest;
      const cmdCount = effectiveManifest?.commands.length ?? 0;
      const syncNote = result.manifest !== undefined
        ? `同步到 ${cmdCount} 条指令`
        : `保留已有 ${cmdCount} 条指令`;
      return c.json({
        ok: true,
        latencyMs: result.latencyMs,
        message: `连接成功（${result.latencyMs}ms，${syncNote}）`,
        worker: toWorkerPublicView(updated ?? worker),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "连接失败";
      return c.json({
        ok: false,
        status: error instanceof WorkerClientError ? error.status : 502,
        message,
      });
    }
  });

  api.delete("/workers/:id", (c) => {
    const removed = deps.repo.deleteWorker(c.req.param("id"));
    return removed ? c.json({ ok: true }) : c.json({ error: "Worker not found" }, 404);
  });

  // --- Grants (Bot <-> Worker Visibility & Routing Matrix) ---

  api.get("/grants", (c) => c.json({ grants: deps.repo.listGrants() }));

  api.put("/grants/:botId/:workerId", async (c) => {
    const botId = c.req.param("botId");
    const workerId = c.req.param("workerId");
    const bot = deps.repo.getBot(botId);
    if (!bot) return c.json({ error: "Bot not found" }, 404);
    if (!deps.repo.getWorker(workerId)) return c.json({ error: "Worker not found" }, 404);

    let body: {
      enabled?: unknown;
      inboundMode?: unknown;
      commandPrefix?: unknown;
      exposeAliases?: unknown;
      allowedScenes?: unknown;
      allowProactive?: unknown;
      allowManage?: unknown;
      proactiveScenes?: unknown;
      priority?: unknown;
    };
    try { body = await c.req.json(); } catch { return c.json({ error: "Invalid JSON" }, 400); }

    const inboundMode = typeof body.inboundMode === "string" ? body.inboundMode : "commands";
    if (!VALID_INBOUND_MODES.has(inboundMode as InboundMode)) {
      return c.json({ error: "Invalid inboundMode" }, 400);
    }

    let commandPrefix: string | null = null;
    if (typeof body.commandPrefix === "string" && body.commandPrefix.trim()) {
      commandPrefix = normalizePrefix(body.commandPrefix);
      if (!commandPrefix) {
        return c.json({ error: "Invalid commandPrefix (expected e.g. /arc)" }, 400);
      }
    }

    const allowedScenes = parseScenes(body.allowedScenes, ["c2c"]);
    if (allowedScenes.length === 0 || !allowedScenes.every((scene) => supportsScene(bot.platform, scene))) {
      return c.json({ error: "allowedScenes must include a supported scene" }, 400);
    }
    const allowProactive = typeof body.allowProactive === "boolean" ? body.allowProactive : false;
    let proactiveScenes = body.proactiveScenes === undefined
      ? parseScenes(undefined)
      : parseScenes(body.proactiveScenes, []);
    if ((allowProactive && proactiveScenes.length === 0) || !proactiveScenes.every((scene) => supportsScene(bot.platform, scene))) {
      return c.json({ error: "proactiveScenes must include a supported scene when allowProactive is enabled" }, 400);
    }
    if (!allowProactive && proactiveScenes.length === 0) {
      proactiveScenes = ["c2c"];
    }
    const priorityRaw = body.priority === undefined ? 100 : Number(body.priority);
    if (!Number.isSafeInteger(priorityRaw) || priorityRaw < 0 || priorityRaw > 10000) {
      return c.json({ error: "priority must be an integer between 0 and 10000" }, 400);
    }

    const grant = deps.repo.upsertGrant({
      botId,
      workerId,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      inboundMode: inboundMode as InboundMode,
      commandPrefix,
      exposeAliases: typeof body.exposeAliases === "boolean" ? body.exposeAliases : true,
      allowedScenes,
      allowProactive,
      allowManage: typeof body.allowManage === "boolean" ? body.allowManage : deps.repo.getGrant(botId, workerId)?.allowManage ?? false,
      proactiveScenes,
      priority: priorityRaw,
    });
    return c.json({ grant });
  });

  api.delete("/grants/:botId/:workerId", (c) => {
    const removed = deps.repo.deleteGrant(c.req.param("botId"), c.req.param("workerId"));
    return removed ? c.json({ ok: true }) : c.json({ error: "Grant not found" }, 404);
  });

  router.route("/admin", api);

  return router;
}

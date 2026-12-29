import { createHash } from "node:crypto";
import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
} from "jose";

export interface AccessConfig {
  /** Zero Trust team domain origin, e.g. https://team.cloudflareaccess.com */
  teamDomain: string;
  /** Application Audience (AUD) tags accepted for the Gateway admin app */
  audiences: string[];
  /** Optional additional email allowlist checked by Gateway */
  allowedEmails?: string[];
}

export type JwksResolver = ReturnType<typeof createRemoteJWKSet>;

export function normalizeHttpsOrigin(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return undefined;
    if (url.pathname !== "/" && url.pathname !== "") return undefined;
    if (url.search || url.hash) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function parseAccessConfig(env: NodeJS.ProcessEnv): AccessConfig | undefined {
  const rawTeam = env.ACCESS_TEAM_DOMAIN?.trim() || "";
  const rawAud = env.ACCESS_AUD?.trim() || "";
  if (!rawTeam && !rawAud) return undefined;
  // Partial Access config must fail fast at startup rather than silently falling back
  // to password auth (which would be an authentication downgrade).
  const teamDomain = normalizeHttpsOrigin(rawTeam);
  const audiences = rawAud.split(",").map((value) => value.trim()).filter(Boolean);
  if (!teamDomain || audiences.length === 0 || audiences.some((aud) => /\s/.test(aud))) {
    throw new Error("Invalid Cloudflare Access config: ACCESS_TEAM_DOMAIN must be a valid https origin and ACCESS_AUD must be non-empty");
  }
  // Blank/unset ACCESS_ALLOWED_EMAILS means no extra Worker-level email filter (Access app policy still applies),
  // matching dotenv conventions for optional keys. Non-blank values must be a valid email list.
  const rawAllowed = env.ACCESS_ALLOWED_EMAILS?.trim() ?? "";
  let allowedEmails: string[] | undefined;
  if (rawAllowed) {
    const list = rawAllowed.split(",").map((value) => value.trim().toLowerCase());
    if (list.length === 0 || list.some((email) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email))) {
      throw new Error("Invalid ACCESS_ALLOWED_EMAILS: expected a comma-separated list of valid email addresses");
    }
    allowedEmails = list;
  }
  return { teamDomain, audiences, ...(allowedEmails ? { allowedEmails } : {}) };
}

const jwksCache = new Map<string, JwksResolver>();

export function getAccessJwks(teamDomain: string): JwksResolver {
  let resolver = jwksCache.get(teamDomain);
  if (!resolver) {
    resolver = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 600_000,
    });
    jwksCache.set(teamDomain, resolver);
  }
  return resolver;
}

export function parseCookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) {
      return trimmed.slice(name.length + 1);
    }
  }
  return undefined;
}

export function extractAccessToken(req: Request): string | undefined {
  // If the assertion header is present at all (even empty/whitespace), never fall back to the cookie.
  const header = req.headers.get("cf-access-jwt-assertion");
  if (header !== null) return header.trim() || undefined;
  const cookie = parseCookieValue(req.headers.get("cookie") ?? undefined, "CF_Authorization")?.trim();
  return cookie || undefined;
}

export class AccessEmailDeniedError extends Error {
  constructor() {
    super("Access email not allowed");
    this.name = "AccessEmailDeniedError";
  }
}

export async function verifyAccessJwt(token: string, config: AccessConfig, jwks?: JwksResolver): Promise<JWTPayload> {
  const resolver = jwks ?? getAccessJwks(config.teamDomain);
  const { payload } = await jwtVerify(token, resolver, {
    algorithms: ["RS256"],
    issuer: config.teamDomain,
    audience: config.audiences,
    requiredClaims: ["exp", "iat", "aud", "iss"],
  });
  if (config.allowedEmails?.length) {
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!email || !config.allowedEmails.includes(email)) throw new AccessEmailDeniedError();
  }
  return payload;
}

export type AccessCheckResult = "ok" | "unauthenticated" | "email-denied" | "unavailable";

export type AccessCheckDetail =
  | { status: "ok"; expiresAtMs: number; sessionKey: string }
  | { status: "unauthenticated" | "email-denied" | "unavailable" };

/**
 * Distinguishes upstream JWKS availability failures (network/timeout/non-200/invalid keyset)
 * from client token failures (bad signature, wrong claims, unknown kid). Only upstream
 * failures should return 503 rather than bouncing the user back to Access login.
 */
function isJwksAvailabilityError(error: unknown): boolean {
  if (error instanceof joseErrors.JWKSTimeout) return true;
  if (error instanceof joseErrors.JWKSInvalid || error instanceof joseErrors.JWKSMultipleMatchingKeys) return true;
  // fetch() network failures reject with a plain TypeError (cause: ...).
  if (error instanceof TypeError) return true;
  // jose's fetchJwks throws the base `JOSEError` (not a subclass) for non-200 responses or invalid JSON.
  if (error && error.constructor === joseErrors.JOSEError) return true;
  return false;
}

export async function checkAccessDetail(
  req: Request,
  config: AccessConfig,
  jwks?: JwksResolver,
): Promise<AccessCheckDetail> {
  const token = extractAccessToken(req);
  if (!token) return { status: "unauthenticated" };
  try {
    const payload = await verifyAccessJwt(token, config, jwks);
    const expiresAtMs = typeof payload.exp === "number" ? payload.exp * 1000 : Date.now();
    const sessionKey = `access:${createHash("sha256").update(token, "utf8").digest("hex")}`;
    return { status: "ok", expiresAtMs, sessionKey };
  } catch (error) {
    if (error instanceof AccessEmailDeniedError) return { status: "email-denied" };
    if (isJwksAvailabilityError(error)) return { status: "unavailable" };
    return { status: "unauthenticated" };
  }
}

export async function checkAccess(req: Request, config: AccessConfig, jwks?: JwksResolver): Promise<AccessCheckResult> {
  const detail = await checkAccessDetail(req, config, jwks);
  return detail.status;
}

function canonicalOrigin(req: Request, publicBaseUrl: string | null): string {
  if (publicBaseUrl) {
    try { return new URL(publicBaseUrl).origin; } catch { /* fall through */ }
  }
  const origin = new URL(req.url).origin;
  if (origin.startsWith("http://localhost") || origin.startsWith("http://127.0.0.1")) return origin;
  return origin;
}

export function accessLoginUrl(config: AccessConfig, req: Request, publicBaseUrl: string | null): string {
  const host = new URL(canonicalOrigin(req, publicBaseUrl)).hostname;
  const url = new URL(`/cdn-cgi/access/login/${host}`, config.teamDomain);
  url.searchParams.set("kid", config.audiences[0]);
  url.searchParams.set("redirect_url", new URL(req.url).pathname + new URL(req.url).search);
  return url.toString();
}

export function accessLogoutUrl(req: Request, publicBaseUrl: string | null): string {
  const base = publicBaseUrl ?? new URL(req.url).origin;
  return new URL("/cdn-cgi/access/logout", base).toString();
}

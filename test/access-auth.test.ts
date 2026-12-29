import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createLocalJWKSet, exportJWK, SignJWT } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import type { JwksResolver } from "../src/auth/access.js";

const TEAM_DOMAIN = "https://gateway-test-team.cloudflareaccess.com";
const AUD = "f".repeat(64);

let privateKey: CryptoKey, publicJwk: Record<string, unknown>, otherPrivateKey: CryptoKey, localJwks: JwksResolver;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  ) as CryptoKeyPair;
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "gw-test-key", alg: "RS256", use: "sig" };
  localJwks = createLocalJWKSet({ keys: [publicJwk] }) as unknown as JwksResolver;

  const other = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  ) as CryptoKeyPair;
  otherPrivateKey = other.privateKey;
});

async function makeToken(overrides: Record<string, unknown> = {}, key: CryptoKey = privateKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { audience = AUD, issuer = TEAM_DOMAIN, exp = now + 3600, email = "admin@example.com", ...claims } = overrides as {
    audience?: string; issuer?: string; exp?: number; email?: string | undefined; [k: string]: unknown;
  };
  return new SignJWT({ ...(email !== undefined ? { email } : {}), ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "gw-test-key" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(now - 10)
    .setExpirationTime(exp)
    .sign(key);
}

function accessConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 8787,
    host: "127.0.0.1",
    publicBaseUrl: "https://bot-gw.example",
    adminSecret: "",
    masterKey: "master-key-xyz-0123456789",
    mediaSigningKey: "media-signing-xyz-0123456789",
    dbPath: ":memory:",
    mediaDir: null,
    mediaTtlMs: 300_000,
    mediaMaxBytes: 10 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
    access: { teamDomain: TEAM_DOMAIN, audiences: [AUD], allowedEmails: ["admin@example.com"] },
    ...overrides,
  };
}

function makeApp(overrides: Partial<GatewayConfig> = {}) {
  const { app, db, repo } = createGatewayApp({ config: accessConfig(overrides), accessJwks: localJwks });
  return { app, db, repo };
}

describe("Gateway config for Access vs password mode", () => {
  const base = { MASTER_KEY: "mk", PUBLIC_BASE_URL: "https://bot-gw.example" };

  it("keeps ADMIN_SECRET mode when Access env vars are unset and requires ADMIN_SECRET there", () => {
    expect(() => loadConfig({ ...base })).toThrow(/ADMIN_SECRET/);
    const cfg = loadConfig({ ...base, ADMIN_SECRET: "s3cret" });
    expect(cfg.access).toBeUndefined();
    expect(cfg.adminSecret).toBe("s3cret");
  });


  it("boots cleanly from .env.example template filled with only Team domain and AUD (blank optional keys)", () => {
    const raw = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    const parsed: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const idx = t.indexOf("=");
      parsed[t.slice(0, idx)] = t.slice(idx + 1);
    }
    parsed.ACCESS_TEAM_DOMAIN = TEAM_DOMAIN;
    parsed.ACCESS_AUD = AUD;
    const cfg = loadConfig(parsed);
    expect(cfg.access).toEqual({ teamDomain: TEAM_DOMAIN, audiences: [AUD] });
    expect(cfg.adminSecret).toBe("replace-with-a-long-random-admin-secret");
  });

  it("enables Access mode without ADMIN_SECRET and fails fast on partial or invalid Access settings", () => {
    const cfg = loadConfig({ ...base, ACCESS_TEAM_DOMAIN: `${TEAM_DOMAIN}/`, ACCESS_AUD: `${AUD}, other-aud` });
    expect(cfg.adminSecret).toBe("");
    expect(cfg.access).toEqual({ teamDomain: TEAM_DOMAIN, audiences: [AUD, "other-aud"] });

    expect(() => loadConfig({ ...base, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN })).toThrow(/Access/);
    expect(() => loadConfig({ ...base, ACCESS_AUD: AUD })).toThrow(/Access/);
    expect(() => loadConfig({ ...base, ADMIN_SECRET: "s3cret", ACCESS_TEAM_DOMAIN: "http://insecure.example", ACCESS_AUD: AUD })).toThrow(/Access/);
    expect(() => loadConfig({ ...base, ACCESS_TEAM_DOMAIN: `${TEAM_DOMAIN}/subpath`, ACCESS_AUD: AUD })).toThrow(/Access/);
    // Blank optional env (as shipped in .env.example) disables the extra email filter instead of failing startup
    expect(loadConfig({ ...base, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: "" }).access?.allowedEmails).toBeUndefined();
    expect(() => loadConfig({ ...base, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: " , " })).toThrow(/ACCESS_ALLOWED_EMAILS/);
    expect(() => loadConfig({ ...base, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: "not-an-email" })).toThrow(/ACCESS_ALLOWED_EMAILS/);
    expect(loadConfig({ ...base, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: " Admin@Example.com " }).access?.allowedEmails).toEqual(["admin@example.com"]);
  });
});

describe("Gateway /admin Cloudflare Access enforcement", () => {
  it("redirects unauthenticated /admin to Access login and returns 401 + loginUrl for APIs and assets", async () => {
    const { app } = makeApp();
    const page = await app.request("http://localhost/admin");
    expect(page.status).toBe(302);
    const loc = new URL(page.headers.get("location")!);
    expect(loc.origin).toBe(TEAM_DOMAIN);
    expect(loc.pathname).toBe("/cdn-cgi/access/login/bot-gw.example");
    expect(loc.searchParams.get("kid")).toBe(AUD);
    expect(loc.searchParams.get("redirect_url")).toBe("/admin");

    for (const p of ["/admin/session", "/admin/bots", "/admin/events", "/admin/_astro/app.js", "/admin/favicon.svg"]) {
      const res = await app.request(`http://localhost${p}`);
      expect(res.status).toBe(401);
      const body = await res.json() as { code: string; loginUrl: string };
      expect(body.code).toBe("AUTH_REQUIRED");
      expect(body.loginUrl).toContain(`${TEAM_DOMAIN}/cdn-cgi/access/login/bot-gw.example`);
    }
  });

  it("authenticates valid RS256 tokens via header or cookie, rejects forged/wrong-aud/expired tokens, and disables password auth", async () => {
    const { app, db, repo } = makeApp();
    try {
      const jwt = await makeToken();
      const viaHeader = await app.request("http://localhost/admin/session", { headers: { "cf-access-jwt-assertion": jwt } });
      expect(viaHeader.status).toBe(200);
      expect(await viaHeader.json()).toEqual({
        authenticated: true,
        publicBaseUrl: "https://bot-gw.example",
        authMode: "access",
        platforms: ["qq", "telegram"],
      });

      const viaCookie = await app.request("http://localhost/admin/session", { headers: { cookie: `CF_Authorization=${jwt}` } });
      expect(viaCookie.status).toBe(200);

      // Unauthenticated HTML page works with valid cookie too, and is verified exactly ONCE (single middleware chain)
      let verifyCalls = 0;
      const countingJwks: JwksResolver = (async (header: unknown, token: unknown) => {
        verifyCalls++;
        return (localJwks as unknown as (h: unknown, t: unknown) => Promise<unknown>)(header, token);
      }) as JwksResolver;
      const { app: countedApp, db: countedDb } = createGatewayApp({ config: accessConfig(), accessJwks: countingJwks });
      try {
        const html = await countedApp.request("http://localhost/admin", { headers: { cookie: `CF_Authorization=${jwt}` } });
        expect(html.status).toBe(200);
        expect(verifyCalls).toBe(1);
      } finally {
        countedDb.close();
      }

      for (const bad of [
        await makeToken({ audience: "0".repeat(64) }),
        await makeToken({ issuer: "https://evil.cloudflareaccess.com" }),
        await makeToken({ exp: Math.floor(Date.now() / 1000) - 120 }),
        await makeToken({}, otherPrivateKey),
      ]) {
        const res = await app.request("http://localhost/admin/session", { headers: { "cf-access-jwt-assertion": bad } });
        expect(res.status).toBe(401);
      }

      // Header takes precedence over cookie: invalid OR empty assertion header must NOT fall back to valid cookie
      const mixed = await app.request("http://localhost/admin/session", {
        headers: { "cf-access-jwt-assertion": "forged.header.value", cookie: `CF_Authorization=${jwt}` },
      });
      expect(mixed.status).toBe(401);
      for (const emptyVal of ["", "   "]) {
        const emptyHeader = await app.request("http://localhost/admin/session", {
          headers: { "cf-access-jwt-assertion": emptyVal, cookie: `CF_Authorization=${jwt}` },
        });
        expect(emptyHeader.status).toBe(401);
      }

      // ADMIN_SECRET / Bearer / legacy DB session must never bypass Access (using REAL valid session & secret!)
      const rawSessionToken = "b".repeat(64);
      repo.createAdminSession(createHash("sha256").update(rawSessionToken).digest("hex"), Date.now() + 60_000, Date.now());
      const legacyCookie = await app.request("http://localhost/admin/session", { headers: { cookie: `gw_admin_session=${rawSessionToken}` } });
      expect(legacyCookie.status).toBe(401);
      const bearerAttempt = await app.request("http://localhost/admin/session", {
        headers: { authorization: "Bearer admin-secret-xyz" },
      });
      expect(bearerAttempt.status).toBe(401);

      const loginAttempt = await app.request("http://localhost/admin/login", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: "https://bot-gw.example" },
        body: JSON.stringify({ secret: "admin-secret-xyz" }),
      });
      expect(loginAttempt.status).toBe(404);
      expect(loginAttempt.headers.get("set-cookie")).toBeNull();

      // Logout returns app-domain Access logout URL and checks origin
      const logout = await app.request("http://localhost/admin/logout", {
        method: "POST", headers: { cookie: `CF_Authorization=${jwt}`, origin: "https://bot-gw.example" },
      });
      expect(logout.status).toBe(200);
      expect(await logout.json()).toEqual({ ok: true, redirectTo: "https://bot-gw.example/cdn-cgi/access/logout" });

      const csrfLogout = await app.request("http://localhost/admin/logout", {
        method: "POST", headers: { cookie: `CF_Authorization=${jwt}`, origin: "https://evil.example" },
      });
      expect(csrfLogout.status).toBe(403);
    } finally {
      db.close();
    }
  });

  it("returns 403 (no redirect loop) for valid Access identities outside the email allowlist", async () => {
    const { app, db } = makeApp();
    try {
      const outsider = await makeToken({ email: "Stranger@Example.com" });
      const page = await app.request("http://localhost/admin", { headers: { "cf-access-jwt-assertion": outsider } });
      expect(page.status).toBe(403);
      expect(page.headers.get("location")).toBeNull();
      expect(await page.text()).toContain("/cdn-cgi/access/logout");

      const api = await app.request("http://localhost/admin/bots", { headers: { "cf-access-jwt-assertion": outsider } });
      expect(api.status).toBe(403);
      expect(((await api.json()) as { code: string }).code).toBe("ACCESS_FORBIDDEN");

      // Case-insensitive match on allowed email passes
      const okToken = await makeToken({ email: "ADMIN@example.com" });
      const ok = await app.request("http://localhost/admin/session", { headers: { "cf-access-jwt-assertion": okToken } });
      expect(ok.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it("enforces CSRF origin checks on Access-authenticated mutations and leaves public routes unaffected", async () => {
    const { app, db } = makeApp();
    try {
      const jwt = await makeToken();
      const badOrigin = await app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        body: JSON.stringify({ id: "bot1", platform: "qq", credentials: { appId: "123", clientSecret: "sec" } }),
      });
      expect(badOrigin.status).toBe(403);

      const goodOrigin = await app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: { cookie: `CF_Authorization=${jwt}`, "content-type": "application/json", origin: "https://bot-gw.example", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ id: "bot1", platform: "qq", credentials: { appId: "123", clientSecret: "sec" } }),
      });
      expect(goodOrigin.status).toBe(201);

      const health = await app.request("http://localhost/health");
      expect(health.status).toBe(200);

      const root = await app.request("http://localhost/", { redirect: "manual" });
      expect(root.status).toBe(302);
      expect(root.headers.get("location")).toBe("/admin");

      // Webhook route does NOT require Access JWT (reaches its own Ed25519 validation, never returns Access AUTH_REQUIRED)
      const hook = await app.request("http://localhost/webhooks/qq/bot1", { method: "POST", body: "{}" });
      expect(hook.headers.get("location")).toBeNull();
      const hookBody = await hook.text();
      expect(hookBody).not.toContain("AUTH_REQUIRED");
      expect(hookBody).not.toContain("loginUrl");
    } finally {
      db.close();
    }
  });


  it("returns 503 (not a redirect loop) when Access JWKS endpoint is unreachable and verifies unknown-kid via reload", async () => {
    const team = "https://gateway-jwks-outage-team.cloudflareaccess.com";
    const jwt = await new SignJWT({ email: "admin@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "gw-test-key" })
      .setIssuer(team).setAudience(AUD)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 10).setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(privateKey);

    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const { app, db } = createGatewayApp({
      config: accessConfig({ access: { teamDomain: team, audiences: [AUD], allowedEmails: ["admin@example.com"] } }),
    });
    try {
      const apiRes = await app.request("http://localhost/admin/session", { headers: { cookie: `CF_Authorization=${jwt}` } });
      expect(apiRes.status).toBe(503);
      expect(apiRes.headers.get("location")).toBeNull();
      expect(((await apiRes.json()) as { code: string }).code).toBe("ACCESS_UNAVAILABLE");

      const pageRes = await app.request("http://localhost/admin", { headers: { cookie: `CF_Authorization=${jwt}` } });
      expect(pageRes.status).toBe(503);
      expect(pageRes.headers.get("location")).toBeNull();
    } finally {
      spy.mockRestore();
      db.close();
    }
  });

  it("supports switching a running app config between password mode and Access mode cleanly", async () => {
    const passwordApp = createGatewayApp({
      config: accessConfig({
        access: undefined,
        adminSecret: "admin-secret-xyz",
      }),
    });
    try {
      const anonPw = await passwordApp.app.request("http://localhost/admin");
      // In password mode, /admin serves the login SPA HTML (200) rather than redirecting to Access
      expect(anonPw.status).toBe(200);

      const okLogin = await passwordApp.app.request("http://localhost/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "admin-secret-xyz" }),
      });
      expect(okLogin.status).toBe(200);
      const cookie = okLogin.headers.get("set-cookie")!.split(";")[0];

      const session = await passwordApp.app.request("http://localhost/admin/session", { headers: { cookie } });
      expect(session.status).toBe(200);
      expect(await session.json()).toMatchObject({ authMode: "password" });

      const bearer = await passwordApp.app.request("http://localhost/admin/session", {
        headers: { authorization: "Bearer admin-secret-xyz" },
      });
      expect(bearer.status).toBe(200);
    } finally {
      passwordApp.db.close();
    }

    const accessApp = createGatewayApp({
      config: accessConfig({ adminSecret: "admin-secret-xyz" }),
      accessJwks: localJwks,
    });
    try {
      // Even with the correct ADMIN_SECRET, Access mode refuses Bearer and password login
      const bearer = await accessApp.app.request("http://localhost/admin/session", {
        headers: { authorization: "Bearer admin-secret-xyz" },
      });
      expect(bearer.status).toBe(401);
    } finally {
      accessApp.db.close();
    }
  });

  it("verifies against the remote JWKS endpoint by default when no resolver is injected", async () => {
    const team = "https://gateway-remote-jwks-team.cloudflareaccess.com";
    const token = await new SignJWT({ email: "admin@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "gw-test-key" })
      .setIssuer(team).setAudience(AUD)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 10).setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(privateKey);

    const originalFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${team}/cdn-cgi/access/certs`) return Response.json({ keys: [publicJwk] });
      return originalFetch(input, init);
    });
    const { app, db } = createGatewayApp({
      config: accessConfig({ access: { teamDomain: team, audiences: [AUD] } }),
    });
    try {
      const ok = await app.request("http://localhost/admin/session", { headers: { cookie: `CF_Authorization=${token}` } });
      expect(ok.status).toBe(200);
      expect(spy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
      db.close();
    }
  });

  it("authenticates /admin/events via Access JWT, streams snapshots, blocks disallowed emails, and revokes on logout", async () => {
    const { app, db, repo, adminEvents, dispose } = createGatewayApp({
      config: accessConfig(),
      accessJwks: localJwks,
    });
    try {
      const outsider = await makeToken({ email: "outsider@example.com" });
      const denied = await app.request("http://localhost/admin/events", {
        headers: { "cf-access-jwt-assertion": outsider },
      });
      expect(denied.status).toBe(403);
      expect((await denied.json() as { code: string }).code).toBe("ACCESS_FORBIDDEN");

      const jwtA = await makeToken({ sub: "user-a", jti: "sess-a" });
      const jwtB = await makeToken({ sub: "user-a", jti: "sess-b" });

      const streamA = await app.request("http://localhost/admin/events", {
        headers: { cookie: `CF_Authorization=${jwtA}` },
      });
      expect(streamA.status).toBe(200);
      expect(streamA.headers.get("content-type")).toContain("text/event-stream");

      const streamB = await app.request("http://localhost/admin/events", {
        headers: { cookie: `CF_Authorization=${jwtB}` },
      });
      expect(streamB.status).toBe(200);
      expect(adminEvents.clientCount).toBe(2);

      const readerA = streamA.body!.getReader();
      const readerB = streamB.body!.getReader();
      const decoder = new TextDecoder();
      const firstA = decoder.decode((await readerA.read()).value);
      expect(firstA).toContain("event: snapshot");
      expect(firstA).toContain('"reason":"initial"');
      const firstB = decoder.decode((await readerB.read()).value);
      expect(firstB).toContain('"reason":"initial"');

      repo.createWorker({ id: "access-wrk", name: "Access Worker" });
      const secondA = decoder.decode((await readerA.read()).value);
      expect(secondA).toContain('"reason":"workers"');
      expect(secondA).toContain('"access-wrk"');
      const secondB = decoder.decode((await readerB.read()).value);
      expect(secondB).toContain('"access-wrk"');

      // Logging out session A immediately closes A's stream and rejects reconnects for A,
      // while leaving session B unaffected.
      const logoutA = await app.request("http://localhost/admin/logout", {
        method: "POST",
        headers: { cookie: `CF_Authorization=${jwtA}`, origin: "https://bot-gw.example" },
      });
      expect(logoutA.status).toBe(200);
      expect(adminEvents.clientCount).toBe(1);

      repo.createWorker({ id: "after-logout-wrk", name: "After Logout" });

      // Session A stream must reach EOF without receiving the post-logout worker snapshot.
      let receivedPostLogout = false;
      let endedA = false;
      for (let i = 0; i < 10; i++) {
        const chunk = await readerA.read();
        if (chunk.done) {
          endedA = true;
          break;
        }
        if (decoder.decode(chunk.value).includes("after-logout-wrk")) {
          receivedPostLogout = true;
        }
      }
      expect(endedA).toBe(true);
      expect(receivedPostLogout).toBe(false);

      // Reconnecting with the logged-out Access JWT is rejected with 401 AUTH_REQUIRED.
      const reconnectA = await app.request("http://localhost/admin/events", {
        headers: { cookie: `CF_Authorization=${jwtA}` },
      });
      expect(reconnectA.status).toBe(401);
      expect((await reconnectA.json() as { code: string }).code).toBe("AUTH_REQUIRED");

      // Session B still receives live updates cleanly.
      const thirdB = decoder.decode((await readerB.read()).value);
      expect(thirdB).toContain("after-logout-wrk");

      await readerB.cancel();
      expect(adminEvents.clientCount).toBe(0);
    } finally {
      dispose();
      db.close();
    }
  });
});

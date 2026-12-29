import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { validateManifest, type CanonicalEventEnvelope } from "../src/protocol/types.js";

function testConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 8787,
    host: "127.0.0.1",
    publicBaseUrl: "https://bot.example.com",
    adminSecret: "test-admin-secret",
    masterKey: "test-master-key-0123456789",
    mediaSigningKey: "test-media-signing-key-0123456789",
    dbPath: ":memory:",
    mediaDir: null,
    mediaTtlMs: 300_000,
    mediaMaxBytes: 5 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
    ...overrides,
  };
}

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };
const TG_SECRET = "secret-12345678";

interface SentTg {
  method: string;
  body: Record<string, unknown>;
}

function makeTgHarness(onWorkerEvent: (env: CanonicalEventEnvelope, body: Record<string, unknown>) => unknown) {
  const sentTg: SentTg[] = [];
  const dispatched: CanonicalEventEnvelope[] = [];
  const pending: Promise<void>[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.telegram.org/bot")) {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      const method = url.split("/").pop()!;
      sentTg.push({ method, body });
      return Response.json({ ok: true, result: { message_id: sentTg.length } });
    }
    if (url === "https://worker.example.com/hook") {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      if (body.type === "ping") {
        return Response.json({ ok: true });
      }
      const env = body as unknown as CanonicalEventEnvelope;
      dispatched.push(env);
      const res = onWorkerEvent(env, body);
      if (res instanceof Response) return res;
      if (res === undefined) return new Response(null, { status: 204 });
      return Response.json(res);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const gateway = createGatewayApp({
    config: testConfig(),
    fetchImpl,
    scheduleBackground: (task) => { pending.push(task); },
  });

  const flush = async () => {
    while (pending.length > 0) {
      await Promise.all(pending.splice(0, pending.length));
    }
  };

  let updateSeq = 1;
  const sendTg = async (chatType: "private" | "supergroup", text: string, fromId = 42) => {
    const id = updateSeq++;
    await gateway.app.request("http://localhost/webhooks/telegram/tg-b", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TG_SECRET },
      body: JSON.stringify({
        update_id: id,
        message: {
          message_id: id,
          from: { id: fromId },
          chat: { id: chatType === "private" ? 42 : -100123, type: chatType },
          text,
        },
      }),
    });
    await flush();
  };

  return { ...gateway, sentTg, dispatched, flush, sendTg };
}

async function registerTgBot(h: { app: { request: (url: string, init?: RequestInit) => Promise<Response> } }) {
  const res = await h.app.request("http://localhost/admin/bots", {
    method: "POST",
    headers: ADMIN_AUTH,
    body: JSON.stringify({
      id: "tg-b",
      platform: "telegram",
      credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: TG_SECRET },
    }),
  });
  expect(res.status).toBe(201);
}

describe("Grant & routing boundaries", () => {
  it("rejects explicit empty or unknown manifest scenes instead of widening to all scenes", async () => {
    expect(validateManifest({ commands: [{ name: "bind", scenes: ["private"] }] })).toBeNull();
    expect(validateManifest({ commands: [{ name: "bind", scenes: [] }] })).toBeNull();
    expect(validateManifest({ commands: [{ name: "bind", scenes: "c2c" }] })).toBeNull();
    expect(validateManifest({ commands: [{ name: "bind" }] })?.commands[0]).not.toHaveProperty("scenes");
    expect(validateManifest({ commands: [{ name: "bind", scenes: ["c2c"] }] })?.commands[0]?.scenes).toEqual(["c2c"]);

    const h = makeTgHarness(() => undefined);
    try {
      await registerTgBot(h);
      const createRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w",
          name: "W",
          endpointUrl: "https://worker.example.com/hook",
        }),
      });
      expect(createRes.status).toBe(201);

      const badCreate = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w-bad",
          name: "WBad",
          manifest: { commands: [{ name: "x", scenes: ["private"] }] },
        }),
      });
      expect(badCreate.status).toBe(400);

      // Direct manifest validation when patching
      const patchBad = await h.app.request("http://localhost/admin/workers/w", {
        method: "PATCH",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ manifest: { commands: [{ name: "x", scenes: [] }] } }),
      });
      expect(patchBad.status).toBe(400);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("ping with invalid manifest preserves cached manifest", async () => {
    const h = makeTgHarness(() => undefined);
    // Override global fetch behavior by re-creating harness that returns manifest on ping
    h.dispose();
    h.db.close();

    let pingMode: "good" | "bad" = "good";
    const sentTg: SentTg[] = [];
    const pending: Promise<void>[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://api.telegram.org/")) {
        sentTg.push({ method: url.split("/").pop()!, body: JSON.parse(String(init?.body || "{}")) });
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      if (url === "https://worker.example.com/hook") {
        const headers = new Headers(init?.headers);
        if (headers.get("x-gateway-action") === "ping") {
          return Response.json({
            ok: true,
            manifest: pingMode === "good"
              ? { namespace: "ops", commands: [{ name: "bind", scenes: ["c2c"] }] }
              : { namespace: "ops", commands: [{ name: "bind", scenes: ["private"] }] },
          });
        }
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const app = createGatewayApp({
      config: testConfig(),
      fetchImpl,
      scheduleBackground: (task) => { pending.push(task); },
    });
    try {
      await app.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook" }),
      });
      const p1 = await app.app.request("http://localhost/admin/workers/w/ping", { method: "POST", headers: ADMIN_AUTH });
      expect(p1.status).toBe(200);
      expect(app.repo.getWorker("w")?.manifest?.commands).toHaveLength(1);

      pingMode = "bad";
      const p2 = await app.app.request("http://localhost/admin/workers/w/ping", { method: "POST", headers: ADMIN_AUTH });
      expect(p2.status).toBe(200);
      expect(app.repo.getWorker("w")?.manifest?.commands[0]?.scenes).toEqual(["c2c"]);
    } finally {
      app.dispose();
      app.db.close();
    }
  });

  it("enforces scene constraints on prefixed aliases and normalizes command.name", async () => {
    const h = makeTgHarness((env) => ({
      action: "reply",
      messages: [{ type: "text", text: `ok:${env.event.command?.name}` }],
    }));
    try {
      await registerTgBot(h);
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w",
          name: "W",
          endpointUrl: "https://worker.example.com/hook",
          manifest: {
            namespace: "ops",
            commands: [
              { name: "bind", aliases: ["/link"], scenes: ["c2c"] },
              { name: "status", aliases: ["/st"], scenes: ["c2c", "group"] },
            ],
          },
        }),
      });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", exposeAliases: false, allowedScenes: ["c2c", "group"] });

      await h.sendTg("supergroup", "/ops bind code1");
      await h.sendTg("supergroup", "/ops link code2");
      expect(h.dispatched).toHaveLength(0);

      await h.sendTg("private", "/ops link code3");
      expect(h.dispatched).toHaveLength(1);
      expect(h.dispatched[0]!.event.command).toMatchObject({ name: "bind", rawArgs: "code3", matchedRoute: "/ops" });

      await h.sendTg("supergroup", "/ops st now");
      expect(h.dispatched[1]!.event.command).toMatchObject({ name: "status", rawArgs: "now" });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("does not resurrect hidden top-level aliases via default fallback when exposeAliases=false", async () => {
    const h = makeTgHarness((env) => ({
      action: "reply",
      messages: [{ type: "text", text: `got:${env.event.command?.name ?? "plain"}` }],
    }));
    try {
      await registerTgBot(h);
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w",
          name: "W",
          endpointUrl: "https://worker.example.com/hook",
          manifest: {
            namespace: "ops",
            commands: [{ name: "status", aliases: ["/st"] }],
          },
        }),
      });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "default", exposeAliases: false });

      await h.sendTg("private", "/status");
      await h.sendTg("private", "/st");
      expect(h.dispatched).toHaveLength(0);

      await h.sendTg("private", "/ops status");
      expect(h.dispatched).toHaveLength(1);
      expect(h.dispatched[0]!.event.command).toMatchObject({ name: "status", matchedRoute: "/ops" });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("reports NO_EFFECTIVE_ROUTES warning for unreachable command grants", async () => {
    const h = makeTgHarness(() => undefined);
    try {
      await registerTgBot(h);
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w",
          name: "W",
          endpointUrl: "https://worker.example.com/hook",
          manifest: { commands: [{ name: "status", aliases: ["/status"] }] },
        }),
      });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", exposeAliases: false });

      const res = await h.app.request("http://localhost/admin/bots/tg-b/routes", { headers: ADMIN_AUTH });
      expect(res.status).toBe(200);
      const preview = await res.json() as { warnings: Array<{ code: string; workerId: string }> };
      expect(preview.warnings.some((w) => w.code === "NO_EFFECTIVE_ROUTES" && w.workerId === "w")).toBe(true);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("blocks /v1/replies and in-flight sync replies after scene permission is revoked", async () => {
    let savedReplyToken = "";
    let revokeDuringDispatch = false;
    let h: ReturnType<typeof makeTgHarness>;

    h = makeTgHarness((env) => {
      savedReplyToken = env.reply.token;
      if (revokeDuringDispatch) {
        h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c"] });
        return { action: "reply", messages: [{ type: "text", text: "should-not-send" }] };
      }
      return { action: "defer" };
    });

    try {
      await registerTgBot(h);
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w",
          name: "W",
          endpointUrl: "https://worker.example.com/hook",
          manifest: { namespace: "ops", commands: [{ name: "run", aliases: ["/run"] }] },
        }),
      });
      const { credentials } = await wRes.json() as { credentials: { apiToken: string } };
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c", "group"] });

      // 1. Async reply after scene revoked
      await h.sendTg("supergroup", "/run task");
      expect(savedReplyToken).not.toBe("");
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c"] });

      const beforeCount = h.sentTg.length;
      const replyRes = await h.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${credentials.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ replyToken: savedReplyToken, message: { type: "text", text: "late" } }),
      });
      expect(replyRes.status).toBe(403);
      expect((await replyRes.json() as { code: string }).code).toBe("SCENE_FORBIDDEN");
      expect(h.sentTg.length).toBe(beforeCount);

      // 2. In-flight sync reply after scene revoked while Worker was running
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c", "group"] });
      revokeDuringDispatch = true;
      const beforeSync = h.sentTg.length;
      await h.sendTg("supergroup", "/run sync-task");
      expect(h.dispatched).toHaveLength(2);
      expect(h.sentTg.length).toBe(beforeSync);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

describe("PR review round 1 regressions", () => {
  it("exact command name wins over an earlier command's alias on prefix invocation", async () => {
    const h = makeTgHarness((env) => ({
      action: "reply",
      messages: [{ type: "text", text: `ok:${env.event.command?.name}` }],
    }));
    try {
      await registerTgBot(h);
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "w",
          name: "W",
          endpointUrl: "https://worker.example.com/hook",
          manifest: {
            namespace: "ops",
            commands: [
              { name: "personal", aliases: ["/stats"], scenes: ["c2c"] },
              { name: "stats", scenes: ["group"] },
            ],
          },
        }),
      });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", exposeAliases: false, allowedScenes: ["c2c", "group"] });

      // Group must hit `stats` (exact name), not `personal` (earlier alias /stats)
      await h.sendTg("supergroup", "/ops stats");
      expect(h.dispatched).toHaveLength(1);
      expect(h.dispatched[0]!.event.command?.name).toBe("stats");

      // Private `/ops stats` still hits exact `stats` if allowed; with scenes group-only it's blocked, alias `/personal` or name `personal` works
      await h.sendTg("private", "/ops personal");
      expect(h.dispatched[1]!.event.command?.name).toBe("personal");
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("distinguishes conflict-shadowed routes and reserved /start, /help prefixes in warnings", async () => {
    const h = makeTgHarness(() => undefined);
    try {
      await registerTgBot(h);
      for (const id of ["w1", "w2", "w3"]) {
        h.repo.createWorker({
          id,
          name: id,
          endpointUrl: "https://worker.example.com/hook",
          manifest: { namespace: id, commands: [{ name: "x", scenes: ["group"] }] },
        });
      }
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w1", commandPrefix: "/ops", exposeAliases: false, allowedScenes: ["group"], priority: 10 });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w2", commandPrefix: "/ops", exposeAliases: false, allowedScenes: ["group"], priority: 20 });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w3", commandPrefix: "/start", exposeAliases: false, allowedScenes: ["group"], priority: 30 });

      const res = await h.app.request("http://localhost/admin/bots/tg-b/routes", { headers: ADMIN_AUTH });
      const preview = await res.json() as {
        routes: Array<{ trigger: string }>;
        warnings: Array<{ workerId: string; message: string }>;
      };
      expect(preview.routes.map((r) => r.trigger)).not.toContain("/start");
      const w2Warn = preview.warnings.find((w) => w.workerId === "w2");
      expect(w2Warn?.message).toContain("已被更高优先级");
      const w3Warn = preview.warnings.find((w) => w.workerId === "w3");
      expect(w3Warn?.message).toContain("保留指令");
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

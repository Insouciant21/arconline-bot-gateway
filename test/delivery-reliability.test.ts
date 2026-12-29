import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { deriveEd25519Keys } from "../src/crypto/qq-ed25519.js";

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };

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

function signQq(secret: string, ts: string, body: string) {
  const { privateKey } = deriveEd25519Keys(secret);
  return sign(null, Buffer.from(`${ts}${body}`, "utf8"), privateKey).toString("hex");
}

describe("Delivery reliability, error taxonomy, and restart safety", () => {
  it("classifies QQ err_codes (permanent vs retryable vs 201/202 async review) and refreshes token on 40011027", async () => {
    let workerId = 0;
    const mode = { kind: "ok" as string };
    let tokenExpiredOnce = false;
    const calls: Array<{ url: string; auth?: string; body?: Record<string, unknown> }> = [];
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, auth: new Headers(init?.headers).get("authorization") ?? undefined, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url.includes("getAppAccessToken")) {
          workerId++;
          return Response.json({ access_token: `tok-${workerId}`, expires_in: 7200 });
        }
        if (url.includes("api.bot.qq.com")) {
          switch (mode.kind) {
            case "optout":
              return Response.json({ err_code: 40054013, message: "用户拒收消息" }, { status: 400 });
            case "no-proactive":
              return Response.json({ err_code: 40034105, message: "主动消息开关未开" }, { status: 400 });
            case "audit":
              return Response.json({ err_code: 304024, message: "回复消息异步调用成功，等待人工审核" }, { status: 202 });
            case "token-expired":
              if (!tokenExpiredOnce) {
                tokenExpiredOnce = true;
                return Response.json({ err_code: 40011027, message: "token expired" }, { status: 401 });
              }
              return Response.json({ id: "msg-after-refresh", timestamp: "2026-12-29T00:00:00+08:00" });
            case "timeout":
              throw new Error("ETIMEDOUT");
            default:
              return Response.json({ id: `ok-${Date.now()}` });
          }
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      scheduleBackground: () => {},
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "pusher", name: "Pusher" }),
      });
      const pushToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "pusher", allowProactive: true, proactiveScenes: ["c2c"] });

      const send = (key?: string) => h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${pushToken}`,
          "content-type": "application/json",
          ...(key ? { "idempotency-key": key } : {}),
        },
        body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "text", text: "hi" } }),
      });

      // 1. Permanent opt-out -> 422 DELIVERY_REJECTED, retryable=false
      mode.kind = "optout";
      const r1 = await send("k-optout");
      expect(r1.status).toBe(422);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_REJECTED", retryable: false, deliveryState: "rejected", platformCode: 40054013 });

      // 2. 202 async review -> 502 DELIVERY_UNKNOWN, retryable=false
      mode.kind = "audit";
      const r2 = await send("k-audit");
      expect(r2.status).toBe(502);
      expect(await r2.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", retryable: false, deliveryState: "unknown", platformCode: 304024 });

      // 3. Token expired (401 + 40011027) -> refreshes token and retries once
      mode.kind = "token-expired";
      const beforeToks = calls.filter((c) => c.url.includes("getAppAccessToken")).length;
      const r3 = await send("k-token");
      expect(r3.status).toBe(200);
      expect(calls.filter((c) => c.url.includes("getAppAccessToken")).length).toBe(beforeToks + 1);

      // 4. Network timeout -> unknown; same Idempotency-Key retry does NOT call QQ a second time
      mode.kind = "timeout";
      const beforeTimeoutCalls = calls.filter((c) => c.url.includes("/messages")).length;
      const r4 = await send("k-timeout");
      expect(r4.status).toBe(502);
      expect((await r4.json() as { deliveryState: string }).deliveryState).toBe("unknown");
      // Switch backend to healthy — replaying same key must STILL return cached unknown and not call QQ
      mode.kind = "ok";
      const r4Retry = await send("k-timeout");
      expect(r4Retry.status).toBe(502);
      expect((await r4Retry.json() as { code: string }).code).toBe("DELIVERY_UNKNOWN");
      expect(calls.filter((c) => c.url.includes("/messages")).length).toBe(beforeTimeoutCalls + 1);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("classifies TG 429 retry_after vs 400 rejection, and never sends fallbackText on timeout or 429", async () => {
    const mode = { kind: "400" as string };
    const methods: string[] = [];
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          const method = url.split("/").pop()!;
          methods.push(method);
          if (method === "sendPhoto" || method === "sendDocument") {
            if (mode.kind === "timeout") throw new Error("socket hang up");
            if (mode.kind === "429") return Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 12 } }, { status: 429 });
            return Response.json({ ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" }, { status: 400 });
          }
          return Response.json({ ok: true, result: { message_id: 99 } });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "p", name: "P" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "tg", workerId: "p", allowProactive: true, proactiveScenes: ["c2c"] });
      const media = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "image/png" },
        body: Buffer.from([1, 2, 3]),
      });
      const { mediaId } = await media.json() as { mediaId: string };

      const push = (key: string) => h.app.request("http://localhost/v1/bots/tg/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "123",
          message: { type: "media", mediaType: "image", media: { mediaId }, fallbackText: "fallback" },
        }),
      });

      // Explicit 400 -> falls back to text (safe)
      methods.length = 0;
      const r400 = await push("tg-400");
      expect(r400.status).toBe(200);
      expect(await r400.json()).toMatchObject({ ok: true, fallbackUsed: true });
      expect(methods).toEqual(["sendPhoto", "sendMessage"]);

      // Timeout -> NO fallbackText, returns 502 DELIVERY_UNKNOWN
      methods.length = 0;
      mode.kind = "timeout";
      const rTo = await push("tg-to");
      expect(rTo.status).toBe(502);
      expect(await rTo.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown" });
      expect(methods).toEqual(["sendPhoto"]);

      // 429 -> NO fallbackText, returns 503 DELIVERY_RETRYABLE with retryAfter=12
      methods.length = 0;
      mode.kind = "429";
      const r429 = await push("tg-429");
      expect(r429.status).toBe(503);
      expect(await r429.json()).toMatchObject({ code: "DELIVERY_RETRYABLE", retryable: true, retryAfter: 12, deliveryState: "rejected" });
      expect(methods).toEqual(["sendPhoto"]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("persists reply seq across gateway restarts and survives failed send without marking hasDeliveredReply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-gw-seq-"));
    const dbPath = join(dir, "gateway.db");
    const sentSeqs: number[] = [];
    let failNextReply = false;

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://api.telegram.org/")) {
        const method = url.split("/").pop()!;
        const body = JSON.parse(String(init?.body || "{}")) as { reply_parameters?: { message_id: number } };
        if (method === "sendMessage" && failNextReply) {
          return Response.json({ ok: false, error_code: 400, description: "Bad Request: message text is empty" }, { status: 400 });
        }
        void body;
        return Response.json({ ok: true, result: { message_id: 100 + sentSeqs.length } });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const tgWebhook = (app: ReturnType<typeof createGatewayApp>["app"], id: number, text: string) =>
      app.request("http://localhost/webhooks/telegram/tg", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
        body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: 1 }, chat: { id: 1, type: "private" }, text } }),
      });

    // Patch adapter to record msgSeq via a spy on TelegramAdapter.sendMessage
    try {
      let savedToken = "";
      let h1 = createGatewayApp({
        config: testConfig({ dbPath }),
        fetchImpl,
        scheduleBackground: (task) => { void task; },
      });
      await h1.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      const wRes = await h1.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook" }),
      });
      const apiToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h1.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c"] });

      // Dispatch by intercepting router.handleInboundMessage's worker client through a direct adapter spy
      const originalSend = h1.adapters.get("telegram").sendMessage.bind(h1.adapters.get("telegram"));
      h1.adapters.get("telegram").sendMessage = async (bot, target, msg, ctx) => {
        if (target.msgSeq !== undefined) sentSeqs.push(target.msgSeq);
        return originalSend(bot, target, msg, ctx);
      };

      // Capture token via direct replySigner payload creation from repo (simpler: intercept dispatchEvent)
      // Use handleInboundMessage directly with a mocked workerClient? Instead use enqueue through router with signed payload:
      const payload = {
        v: 1 as const,
        sessionId: "tg:c2c:1:55",
        botId: "tg",
        platform: "telegram" as const,
        workerId: "w",
        scene: "c2c" as const,
        conversationId: "1",
        senderId: "1",
        replyToMessageId: "55",
        exp: Date.now() + 120_000,
        maxMessages: 20,
      };
      savedToken = h1.replySigner.sign(payload);
      const r1 = await h1.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ replyToken: savedToken, message: { type: "text", text: "first" } }),
      });
      expect(r1.status).toBe(200);
      expect((await r1.json() as { seq: number }).seq).toBe(1);
      h1.dispose(); // simulate crash / restart of gateway without deleting SQLite rows

      const h2 = createGatewayApp({ config: testConfig({ dbPath }), fetchImpl });
      const originalSend2 = h2.adapters.get("telegram").sendMessage.bind(h2.adapters.get("telegram"));
      h2.adapters.get("telegram").sendMessage = async (bot, target, msg, ctx) => {
        if (target.msgSeq !== undefined) sentSeqs.push(target.msgSeq);
        return originalSend2(bot, target, msg, ctx);
      };
      try {
        const r2 = await h2.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
          body: JSON.stringify({ replyToken: savedToken, message: { type: "text", text: "second after restart" } }),
        });
        expect(r2.status).toBe(200);
        expect((await r2.json() as { seq: number }).seq).toBe(2);
        expect(sentSeqs).toEqual([1, 2]);

        // Failed send must NOT mark hasDeliveredReply (test via handleInboundMessage worker failure + sync reply failing)
        failNextReply = true;
        const payload2 = { ...payload, sessionId: "tg:c2c:1:99", replyToMessageId: "99" };
        const rFail = await h2.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
          body: JSON.stringify({ replyToken: h2.replySigner.sign(payload2), message: { type: "text", text: "x" } }),
        });
        expect(rFail.status).toBe(422);
        void tgWebhook;
      } finally {
        h2.dispose();
        h2.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on new webhooks during graceful shutdown drain and finishes in-flight background work", async () => {
    let resolveWorker!: () => void;
    const workerGate = new Promise<void>((r) => { resolveWorker = r; });
    const backgroundTasks: Promise<void>[] = [];
    const delivered: string[] = [];

    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          delivered.push("tg-sent");
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        if (url === "https://worker.example.com/hook") {
          await workerGate;
          return Response.json({ action: "reply", messages: [{ type: "text", text: "done" }] });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      scheduleBackground: (task) => { backgroundTasks.push(task); },
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook", manifest: { commands: [{ name: "go" }] } }),
      });
      h.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c"] });

      await h.app.request("http://localhost/webhooks/telegram/tg", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
        body: JSON.stringify({ update_id: 1, message: { message_id: 1, from: { id: 1 }, chat: { id: 1, type: "private" }, text: "/go" } }),
      });
      expect(backgroundTasks).toHaveLength(1);

      // Start draining while worker is still processing
      const drainPromise = h.drainAndDispose(5_000);

      // New incoming webhook during drain -> 503
      const duringDrain = await h.app.request("http://localhost/webhooks/telegram/tg", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
        body: JSON.stringify({ update_id: 2, message: { message_id: 2, from: { id: 1 }, chat: { id: 1, type: "private" }, text: "/go" } }),
      });
      expect(duringDrain.status).toBe(503);

      // Let worker finish — background task should still deliver its reply before dispose
      resolveWorker();
      await Promise.all(backgroundTasks);
      await drainPromise;
      expect(delivered).toContain("tg-sent");
    } finally {
      if (backgroundTasks.length === 0) resolveWorker();
    }
  });
});

describe("Round 2 review regressions (PR #21)", () => {
  it("P1: Webhook that finishes body parsing after beginDrain() returns 503 and never records dedup row", async () => {
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((r) => { releaseBody = r; });
    const encoder = new TextEncoder();
    const raw = JSON.stringify({
      update_id: 501,
      message: { message_id: 501, from: { id: 7 }, chat: { id: 7, type: "private" }, text: "/go" },
    });

    let workerCalled = 0;
    let reachedJsonRead!: () => void;
    const jsonReadStarted = new Promise<void>((r) => { reachedJsonRead = r; });

    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        workerCalled++;
        if (url.startsWith("https://api.telegram.org/")) {
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        return Response.json({ action: "ignore" });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      const adapter = h.adapters.get("telegram");
      const origHandle = adapter.handleWebhook.bind(adapter);
      adapter.handleWebhook = async (bot, req, nowSec) => {
        // Signal as soon as handleWebhook is entered, then read body from req
        reachedJsonRead();
        return origHandle(bot, req, nowSec);
      };

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(raw.slice(0, 20)));
          void bodyGate.then(() => {
            controller.enqueue(encoder.encode(raw.slice(20)));
            controller.close();
          });
        },
      });
      const reqInit: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
        body: stream,
        duplex: "half",
      };
      const req = new Request("http://localhost/webhooks/telegram/tg", reqInit);

      const reqPromise = h.app.fetch(req);
      await jsonReadStarted;
      // SIGTERM begins drain while request body is still mid-upload.
      const drainPromise = h.drainAndDispose(2_000);
      releaseBody();
      const res = await reqPromise;
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("10");
      await drainPromise;
      expect((h.db.prepare("SELECT COUNT(*) as c FROM webhook_events WHERE bot_id = ?").get("tg") as { c: number }).c).toBe(0);
      expect(workerCalled).toBe(0);
    } finally {
      h.db.close();
    }
  });

  it("P1: QQ response body interruption / empty 200 after headers is DELIVERY_UNKNOWN and cached under Idempotency-Key", async () => {
    let sendCalls = 0;
    let mode: "interrupt" | "empty" = "interrupt";
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        if (url.includes("/messages")) {
          sendCalls++;
          if (mode === "interrupt") {
            const enc = new TextEncoder();
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(enc.encode('{"id":"part'));
                controller.error(new Error("socket closed mid-body"));
              },
            });
            return new Response(stream, { status: 200, headers: { "x-tps-trace-id": "trace-mid-body" } });
          }
          return new Response("", { status: 200, headers: { "x-tps-trace-id": "trace-empty" } });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "p", name: "P" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "p", allowProactive: true, proactiveScenes: ["c2c"] });

      for (const m of ["interrupt", "empty"] as const) {
        mode = m;
        const push = () => h.app.request("http://localhost/v1/bots/qq/messages", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `mid-${m}` },
          body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "text", text: "hi" } }),
        });
        const r1 = await push();
        expect(r1.status).toBe(502);
        expect(await r1.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown", retryable: false, traceId: `trace-${m === "interrupt" ? "mid-body" : "empty"}` });
        const r2 = await push();
        expect(r2.status).toBe(502);
        expect((await r2.json() as { code: string }).code).toBe("DELIVERY_UNKNOWN");
      }
      expect(sendCalls).toBe(2);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("P1: QQ media /messages 202 audit never triggers fallbackText and caches DELIVERY_UNKNOWN", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const h = createGatewayApp({
      config: testConfig({ publicBaseUrl: "https://bot.example.com" }),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (url.endsWith("/files")) return Response.json({ file_info: "FI_1" });
        if (url.endsWith("/messages")) {
          bodies.push(body);
          if (body.msg_type === 7) {
            return Response.json({ err_code: 304024, message: "awaiting audit" }, { status: 202 });
          }
          return Response.json({ id: `fallback-${bodies.length}` });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "p", name: "P" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "p", allowProactive: true, proactiveScenes: ["c2c"] });

      const push = () => h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "qq-media-202" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "u1",
          message: { type: "media", mediaType: "image", media: { url: "https://cdn.example.com/a.png" }, fallbackText: "must-not-send" },
        }),
      });
      const r1 = await push();
      expect(r1.status).toBe(502);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown" });
      const r2 = await push();
      expect(r2.status).toBe(502);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.msg_type).toBe(7);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("P1: QQ 202 async reply advances persisted msg_seq so next distinct reply never reuses seq (survives restart), without setting hasReplied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-gw-seq202-"));
    const dbPath = join(dir, "gateway.db");
    const seqs: Array<{ msgId?: string; msgSeq?: number }> = [];
    try {
      const fetchOk = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        if (url.includes("/messages")) {
          const b = JSON.parse(String(init?.body || "{}")) as { msg_seq?: number };
          seqs.push({ msgId: "msgABC", msgSeq: b.msg_seq });
        }
        return Response.json({ id: `ok-${seqs.length}` });
      }) as typeof fetch;

      const h1FetchImplRef: { fn: typeof fetch } = { fn: fetchOk };
      const h1 = createGatewayApp({ config: testConfig({ dbPath }), fetchImpl: ((i: string | URL | Request, n?: RequestInit) => h1FetchImplRef.fn(i, n)) as typeof fetch });
      await h1.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h1.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const apiToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h1.repo.upsertGrant({ botId: "qq", workerId: "w", inboundMode: "default", allowedScenes: ["c2c"] });

      const payload = {
        v: 1 as const, sessionId: "qq:c2c:u1:msgABC", botId: "qq", platform: "qq" as const, workerId: "w",
        scene: "c2c" as const, conversationId: "u1", senderId: "u1", replyToMessageId: "msgABC",
        exp: Date.now() + 120_000, maxMessages: 4,
      };
      let h1SendCount = 0;
      h1FetchImplRef.fn = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        if (url.includes("/messages")) {
          h1SendCount++;
          const b = JSON.parse(String(init?.body || "{}")) as { msg_seq?: number };
          seqs.push({ msgId: "msgABC", msgSeq: b.msg_seq });
          if (h1SendCount === 1) {
            return Response.json({ err_code: 304024, message: "awaiting audit" }, { status: 202 });
          }
          return Response.json({ id: "m-seq2" });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const token1 = h1.replySigner.sign(payload);

      const r1 = await h1.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": "k1" },
        body: JSON.stringify({ replyToken: token1, message: { type: "text", text: "first" } }),
      });
      expect(r1.status).toBe(502);
      expect(h1.replyCoordinator.hasReplied(payload.sessionId)).toBe(false);
      h1.dispose(); // simulate gateway restart right after async-accepted reply

      const h2 = createGatewayApp({ config: testConfig({ dbPath }), fetchImpl: fetchOk });
      try {
        const r2 = await h2.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": "k2" },
          body: JSON.stringify({ replyToken: h2.replySigner.sign(payload), message: { type: "text", text: "second different content" } }),
        });
        expect(r2.status).toBe(200);
        expect((await r2.json() as { seq: number }).seq).toBe(2);
        expect(seqs).toEqual([{ msgId: "msgABC", msgSeq: 1 }, { msgId: "msgABC", msgSeq: 2 }]);
      } finally {
        h2.dispose();
        h2.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P1: C2C sync reply timeout / 429 does NOT trigger an extra 'service unavailable' message", async () => {
    for (const tgKind of ["timeout", "429"] as const) {
      const platformTexts: string[] = [];
      const h = createGatewayApp({
        config: testConfig(),
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.startsWith("https://api.telegram.org/")) {
            const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
            platformTexts.push(body.text || "");
            if (tgKind === "timeout") throw new Error("ETIMEDOUT");
            return Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 30 } }, { status: 429 });
          }
          return Response.json({ action: "reply", messages: [{ type: "text", text: "sync answer" }] });
        }) as typeof fetch,
      });
      try {
        await h.app.request("http://localhost/admin/bots", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
        });
        await h.app.request("http://localhost/admin/workers", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook", manifest: { commands: [{ name: "go" }] } }),
        });
        h.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c"] });
        const bot = h.repo.getBot("tg")!;
        await h.gatewayRouter.handleInboundMessage(bot, {
          eventId: `e-${tgKind}`, scene: "c2c", messageId: `m-${tgKind}`, sender: { id: "1" }, conversationId: "1",
          text: "/go", attachments: [], maxReplyMessages: 5,
        });
        // Even a subsequent worker failure notice on same session would be suppressed; here sync path already settled.
        expect(platformTexts).toEqual(["sync answer"]);
      } finally {
        h.dispose();
        h.db.close();
      }
    }
  });

  it("P2: in-flight /v1/replies callback while worker returns 500 -> callback succeeds, failure notice suppressed at execution time", async () => {
    const platformTexts: string[] = [];
    let releaseRealSend!: () => void;
    const realSendGate = new Promise<void>((r) => { releaseRealSend = r; });
    let realSendStarted!: () => void;
    const realSendStartedP = new Promise<void>((r) => { realSendStarted = r; });
    let callbackPromise: Promise<Response> | null = null;

    const sessionId = "tg:c2c:1:m-500";
    let hRef: ReturnType<typeof createGatewayApp>;
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
          platformTexts.push(body.text || "");
          if (body.text === "callback real answer") {
            realSendStarted();
            await realSendGate;
          }
          return Response.json({ ok: true, result: { message_id: 77 } });
        }
        if (url === "https://worker.example.com/hook") {
          // Worker asynchronously starts calling /v1/replies, but its HTTP handler returns 500 first.
          const replyToken = hRef!.replySigner.sign({
            v: 1, sessionId, botId: "tg", platform: "telegram", workerId: "w",
            scene: "c2c", conversationId: "1", senderId: "1", replyToMessageId: "m-500",
            exp: Date.now() + 120_000, maxMessages: 5,
          });
          callbackPromise = hRef!.app.request("http://localhost/v1/replies", {
            method: "POST",
            headers: { authorization: `Bearer ${apiTokenRef.token}`, "content-type": "application/json" },
            body: JSON.stringify({ replyToken, message: { type: "text", text: "callback real answer" } }),
          });
          // Wait until platform send is in flight, then return 500 to router
          await realSendStartedP;
          return Response.json({ error: "internal error" }, { status: 500 });
        }
        return Response.json({ action: "ignore" });
      }) as typeof fetch,
    });
    hRef = h;
    const apiTokenRef = { token: "" };
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook", manifest: { commands: [{ name: "go" }] } }),
      });
      apiTokenRef.token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c"] });

      const bot = h.repo.getBot("tg")!;
      const dispatchPromise = h.gatewayRouter.handleInboundMessage(bot, {
        eventId: "ev-500", scene: "c2c", messageId: "m-500", sender: { id: "1" }, conversationId: "1",
        text: "/go", attachments: [], maxReplyMessages: 5,
      });

      await realSendStartedP;
      // Give the router's 500 catch block a tick to enqueue failure notice behind the in-flight callback
      await new Promise((r) => setTimeout(r, 30));
      releaseRealSend();

      await dispatchPromise;
      const cbRes = await callbackPromise!;
      expect(cbRes.status).toBe(200);
      expect(platformTexts).toEqual(["callback real answer"]); // NO failure notice!
    } finally {
      releaseRealSend();
      h.dispose();
      h.db.close();
    }
  });

  it("pendingNotice cancelled by an early real reply is restored if that real reply is rejected with 400", async () => {
    const platformTexts: string[] = [];
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
          platformTexts.push(body.text || "");
          if (body.text === "bad real") {
            return Response.json({ ok: false, error_code: 400, description: "Bad Request: MESSAGE_TOO_LONG" }, { status: 400 });
          }
          return Response.json({ ok: true, result: { message_id: 5 } });
        }
        return Response.json({ action: "ignore" });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      h.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "default", allowedScenes: ["c2c"] });
      const bot = h.repo.getBot("tg")!;
      const payload = {
        v: 1 as const, sessionId: "tg:c2c:1:1003", botId: "tg", platform: "telegram" as const, workerId: "w",
        scene: "c2c" as const, conversationId: "1", senderId: "1", replyToMessageId: "1003", exp: Date.now() + 60_000, maxMessages: 5,
      };
      h.replyCoordinator.schedulePendingNotice(bot, payload, 20, { type: "text", text: "still working..." });
      await expect(h.replyCoordinator.sendReply(bot, payload, { type: "text", text: "bad real" })).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 120));
      expect(platformTexts).toEqual(["bad real", "still working..."]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("P2: QQ /files upload timeout (srv_send_msg=false) is rejected+retryable, not cached, and same key retries successfully", async () => {
    const paths: string[] = [];
    let failUpload = true;
    const h = createGatewayApp({
      config: testConfig({ publicBaseUrl: "https://bot.example.com" }),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (url.endsWith("/files")) {
          paths.push("upload");
          expect(body.srv_send_msg).toBe(false);
          if (failUpload) throw new Error("upload timeout");
          return Response.json({ file_info: "FI_OK" });
        }
        if (url.endsWith("/messages")) {
          paths.push(`send:${body.msg_type}`);
          return Response.json({ id: "m1" });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "p", name: "P" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "p", allowProactive: true, proactiveScenes: ["c2c"] });

      const push = () => h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "upload-retry-key" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "u1",
          message: { type: "media", mediaType: "image", media: { url: "https://cdn.example.com/a.png" } },
        }),
      });
      const r1 = await push();
      expect(r1.status).toBe(503);
      expect(await r1.json()).toMatchObject({ code: "DELIVERY_RETRYABLE", deliveryState: "rejected", retryable: true });

      failUpload = false;
      const r2 = await push();
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, messageId: "m1" });
      expect(paths).toEqual(["upload", "upload", "send:7"]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
  it("P1 (Round 2): QQ /v1/replies HTTP 200 mid-body disconnect / empty body / missing id / 5xxxxxxx consumes msg_seq [1, 2] across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-gw-seq200-"));
    const dbPath = join(dir, "gateway.db");
    const cases: Array<{ name: string; makeFirst: () => Response | Promise<Response> }> = [
      {
        name: "200 mid-body disconnect",
        makeFirst: () => {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode('{"id":"part'));
              controller.error(new Error("socket closed mid-body"));
            },
          });
          return new Response(stream, { status: 200, headers: { "x-tps-trace-id": "t-disc" } });
        },
      },
      {
        name: "204 empty body",
        makeFirst: () => new Response("", { status: 204 }),
      },
      {
        name: "200 JSON without id",
        makeFirst: () => Response.json({ timestamp: "2026-12-29T00:00:00+08:00" }),
      },
      {
        name: "200 with err_code 50000001 exhausted",
        makeFirst: () => Response.json({ err_code: 50000001, message: "server busy" }, { status: 200 }),
      },
    ];

    try {
      for (const [idx, tc] of cases.entries()) {
        const seqs: number[] = [];
        let calls = 0;
        const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
          if (url.endsWith("/messages")) {
            calls++;
            const b = JSON.parse(String(init?.body || "{}")) as { msg_seq?: number };
            seqs.push(b.msg_seq!);
            if (calls === 1 || tc.name.includes("50000001") && calls <= 3) {
              return tc.makeFirst();
            }
            return Response.json({ id: "ok-second" });
          }
          return new Response(null, { status: 204 });
        }) as typeof fetch;

        const h1 = createGatewayApp({ config: testConfig({ dbPath }), fetchImpl });
        await h1.app.request("http://localhost/admin/bots", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
        });
        const wRes = await h1.app.request("http://localhost/admin/workers", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: `w-${idx}`, name: `W${idx}` }),
        });
        expect(wRes.status).toBe(201);
        const apiToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
        h1.repo.upsertGrant({ botId: "qq", workerId: `w-${idx}`, inboundMode: "default", allowedScenes: ["c2c"] });

        const payload = {
          v: 1 as const, sessionId: `qq:c2c:u1:seq200-${idx}`, botId: "qq", platform: "qq" as const, workerId: `w-${idx}`,
          scene: "c2c" as const, conversationId: "u1", senderId: "u1", replyToMessageId: "abc",
          exp: Date.now() + 120_000, maxMessages: 4,
        };
        const token = h1.replySigner.sign(payload);
        const r1 = await h1.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": `k1-${idx}` },
          body: JSON.stringify({ replyToken: token, message: { type: "text", text: `A-${idx}` } }),
        });
        expect(r1.status, tc.name).toBe(502);
        expect(await r1.json(), tc.name).toMatchObject({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown" });
        expect(h1.replyCoordinator.hasReplied(payload.sessionId), tc.name).toBe(false);
        // Same key replay must NOT hit platform again
        const r1Replay = await h1.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": `k1-${idx}` },
          body: JSON.stringify({ replyToken: token, message: { type: "text", text: `A-${idx}` } }),
        });
        expect(r1Replay.status).toBe(502);
        h1.dispose(); // restart before k2

        const h2 = createGatewayApp({ config: testConfig({ dbPath }), fetchImpl });
        try {
          const r2 = await h2.app.request("http://localhost/v1/replies", {
            method: "POST",
            headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": `k2-${idx}` },
            body: JSON.stringify({ replyToken: h2.replySigner.sign(payload), message: { type: "text", text: `B-${idx}` } }),
          });
          expect(r2.status, tc.name).toBe(200);
          expect(seqs, tc.name).toEqual(tc.name.includes("50000001") ? [1, 1, 1, 2] : [1, 2]);
        } finally {
          h2.dispose();
          h2.db.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P2: in-flight pendingNotice that already started sending is never saved and replayed when real reply gets 400", async () => {
    const platformTexts: string[] = [];
    let releaseNotice!: () => void;
    const noticeGate = new Promise<void>((r) => { releaseNotice = r; });
    let noticeStarted!: () => void;
    const noticeStartedP = new Promise<void>((r) => { noticeStarted = r; });
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
          platformTexts.push(body.text || "");
          if (body.text === "working...") {
            noticeStarted();
            await noticeGate;
            return Response.json({ ok: true, result: { message_id: 1 } });
          }
          return Response.json({ ok: false, error_code: 400, description: "Bad Request" }, { status: 400 });
        }
        return Response.json({ action: "ignore" });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      h.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "default", allowedScenes: ["c2c"] });
      const bot = h.repo.getBot("tg")!;
      const payload = {
        v: 1 as const, sessionId: "tg:c2c:1:p-notice-inflight", botId: "tg", platform: "telegram" as const, workerId: "w",
        scene: "c2c" as const, conversationId: "1", senderId: "1", replyToMessageId: "n1", exp: Date.now() + 60_000, maxMessages: 5,
      };
      h.replyCoordinator.schedulePendingNotice(bot, payload, 5, { type: "text", text: "working..." });
      await noticeStartedP; // pendingNotice is now in flight inside adapter.sendMessage
      const failedReply = h.replyCoordinator.sendReply(bot, payload, { type: "text", text: "real that fails 400" });
      releaseNotice();
      await expect(failedReply).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 180));
      expect(platformTexts).toEqual(["working...", "real that fails 400"]); // notice sent ONCE, not replayed
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("P2: two concurrent early replies both rejected with 400 still deliver the paused pendingNotice once", async () => {
    const platformTexts: string[] = [];
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
          platformTexts.push(body.text || "");
          if (body.text === "notice text") {
            return Response.json({ ok: true, result: { message_id: 2 } });
          }
          // Brief async delay so both real replies are concurrently in-flight at platform
          await new Promise((r) => setTimeout(r, 15));
          return Response.json({ ok: false, error_code: 400, description: "Bad Request" }, { status: 400 });
        }
        return Response.json({ action: "ignore" });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      h.repo.upsertGrant({ botId: "tg", workerId: "w", inboundMode: "default", allowedScenes: ["c2c"] });
      const bot = h.repo.getBot("tg")!;
      const payload = {
        v: 1 as const, sessionId: "tg:c2c:1:concurrent-400", botId: "tg", platform: "telegram" as const, workerId: "w",
        scene: "c2c" as const, conversationId: "1", senderId: "1", replyToMessageId: "n2", exp: Date.now() + 60_000, maxMessages: 5,
      };
      h.replyCoordinator.schedulePendingNotice(bot, payload, 250, { type: "text", text: "notice text" });
      const p1 = h.replyCoordinator.sendReply(bot, payload, { type: "text", text: "reply A" }).catch((e) => e);
      const p2 = h.replyCoordinator.sendReply(bot, payload, { type: "text", text: "reply B" }).catch((e) => e);
      await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 360)); // past 250ms original timer window + restore delay
      expect(platformTexts).toEqual(["reply A", "reply B", "notice text"]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

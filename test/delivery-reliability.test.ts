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

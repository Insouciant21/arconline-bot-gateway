import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { deriveEd25519Keys, verifyWebhookSignature } from "../src/crypto/qq-ed25519.js";
import { verifyGatewaySignature } from "../src/protocol/signing.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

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

function signQqBody(secret: string, timestamp: string, rawBody: string): string {
  const { privateKey } = deriveEd25519Keys(secret);
  return sign(null, Buffer.from(`${timestamp}${rawBody}`, "utf8"), privateKey).toString("hex");
}

function makeHarness(
  fetchHandler: (url: string, init?: RequestInit) => Promise<Response>,
  configOverrides: Partial<GatewayConfig> = {},
) {
  const pending: Promise<void>[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return fetchHandler(url, init);
  }) as typeof fetch;

  const gateway = createGatewayApp({
    config: testConfig(configOverrides),
    fetchImpl,
    scheduleBackground: (task) => { pending.push(task); },
    nowSeconds: () => 1_750_000_000,
  });

  const flush = async () => {
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
    }
  };

  return { ...gateway, flush };
}

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };

describe("Bot Gateway Protocol v1 & Multi-Platform Routing", () => {
  it("handles QQ op=13 validation challenge, C2C & Group routing, HMAC signing, and sync replies", async () => {
    const qqMessages: Array<{ url: string; body: Record<string, unknown> }> = [];
    const receivedEnvelopes: CanonicalEventEnvelope[] = [];
    let workerSigningSecret = "";

    const harness = makeHarness(async (url, init) => {
      if (url === "https://bots.qq.com/app/getAppAccessToken") {
        return Response.json({ access_token: "qq-access-token", expires_in: 7200 });
      }
      if (url.startsWith("https://api.bot.qq.com/")) {
        qqMessages.push({ url, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
        return Response.json({ id: `qq-out-${qqMessages.length}` });
      }
      if (url === "https://arc.example.com/api/bot/gateway") {
        const headers = new Headers(init?.headers);
        const rawBody = String(init?.body || "");
        expect(
          verifyGatewaySignature(
            workerSigningSecret,
            headers.get("x-gateway-timestamp"),
            headers.get("x-gateway-signature"),
            rawBody,
            1_750_000_000,
          ),
        ).toBe(true);

        const action = headers.get("x-gateway-action");
        if (action === "ping") {
          return Response.json({
            ok: true,
            name: "ArcOnline",
            description: "Arcaea B50 成绩服务",
            manifest: {
              namespace: "arc",
              commands: [
                { name: "bind", aliases: ["/bind"], description: "绑定账号", scenes: ["c2c"] },
                { name: "b50", aliases: ["/b50"], description: "查询 B50", scenes: ["c2c", "group"] },
              ],
            },
          });
        }

        const env = JSON.parse(rawBody) as CanonicalEventEnvelope;
        receivedEnvelopes.push(env);
        return Response.json({
          action: "reply",
          messages: [{ type: "text", text: `handled:${env.event.scene}:${env.event.command?.name}:${env.event.command?.rawArgs}` }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      // 1. Register QQ Bot
      const botRes = await harness.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "qq-main",
          platform: "qq",
          label: "主 QQ Bot",
          credentials: { appId: "1020001", clientSecret: "qq-secret-abcdef123456" },
        }),
      });
      expect(botRes.status).toBe(201);

      // 2. Register Worker & sync manifest via ping
      const workerRes = await harness.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "arconline",
          name: "ArcOnline",
          endpointUrl: "https://arc.example.com/api/bot/gateway",
        }),
      });
      expect(workerRes.status).toBe(201);
      const workerCreated = await workerRes.json() as { credentials: { signingSecret: string; apiToken: string } };
      workerSigningSecret = workerCreated.credentials.signingSecret;

      const pingRes = await harness.app.request("http://localhost/admin/workers/arconline/ping", {
        method: "POST",
        headers: ADMIN_AUTH,
      });
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toMatchObject({ ok: true });

      // 3. Grant visibility (c2c + group)
      const grantRes = await harness.app.request("http://localhost/admin/grants/qq-main/arconline", {
        method: "PUT",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          enabled: true,
          inboundMode: "commands",
          exposeAliases: true,
          allowedScenes: ["c2c", "group"],
          allowProactive: false,
        }),
      });
      expect(grantRes.status).toBe(200);

      // 4. QQ op=13 validation challenge
      const challengeRes = await harness.app.request("http://localhost/webhooks/qq/qq-main", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: 13, d: { plain_token: "tok_abc123", event_ts: "1750000000" } }),
      });
      expect(challengeRes.status).toBe(200);
      const challengeJson = await challengeRes.json() as { plain_token: string; signature: string };
      expect(challengeJson.plain_token).toBe("tok_abc123");
      expect(verifyWebhookSignature("qq-secret-abcdef123456", "1750000000", challengeJson.signature, "tok_abc123")).toBe(true);

      // 5. QQ C2C /help is generated dynamically from visible grants
      const helpBody = JSON.stringify({
        op: 0,
        id: "evt-help-1",
        t: "C2C_MESSAGE_CREATE",
        d: { id: "msg-help-1", content: "/help", author: { user_openid: "u-1" } },
      });
      const helpRes = await harness.app.request("http://localhost/webhooks/qq/qq-main", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": "1750000000",
          "x-signature-ed25519": signQqBody("qq-secret-abcdef123456", "1750000000", helpBody),
        },
        body: helpBody,
      });
      expect(helpRes.status).toBe(200);
      await harness.flush();
      expect(qqMessages[0].url).toContain("/v2/users/u-1/messages");
      expect(String(qqMessages[0].body.content)).toContain("ArcOnline");
      expect(String(qqMessages[0].body.content)).toContain("/b50");

      // 6. QQ C2C /b50 text routes via alias
      const b50Body = JSON.stringify({
        op: 0,
        id: "evt-b50-1",
        t: "C2C_MESSAGE_CREATE",
        d: { id: "msg-b50-1", content: "/b50 text", author: { user_openid: "u-1" } },
      });
      await harness.app.request("http://localhost/webhooks/qq/qq-main", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": "1750000000",
          "x-signature-ed25519": signQqBody("qq-secret-abcdef123456", "1750000000", b50Body),
        },
        body: b50Body,
      });
      await harness.flush();
      expect(receivedEnvelopes).toHaveLength(1);
      expect(receivedEnvelopes[0].event.command).toEqual({
        name: "b50",
        args: ["text"],
        rawArgs: "text",
        matchedRoute: "/b50",
      });
      expect(qqMessages[1].body.content).toBe("handled:c2c:b50:text");

      // 7. QQ Group @Bot /arc b50 routes via namespace prefix to /v2/groups/:group_openid/messages
      const groupBody = JSON.stringify({
        op: 0,
        id: "evt-grp-1",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg-grp-1",
          content: "<@!999> /arc b50 custom",
          group_openid: "grp-88",
          author: { member_openid: "mem-7" },
        },
      });
      await harness.app.request("http://localhost/webhooks/qq/qq-main", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": "1750000000",
          "x-signature-ed25519": signQqBody("qq-secret-abcdef123456", "1750000000", groupBody),
        },
        body: groupBody,
      });
      await harness.flush();
      expect(receivedEnvelopes).toHaveLength(2);
      expect(receivedEnvelopes[1].event.scene).toBe("group");
      expect(receivedEnvelopes[1].event.conversation.id).toBe("grp-88");
      expect(receivedEnvelopes[1].event.sender.id).toBe("mem-7");
      expect(receivedEnvelopes[1].event.command?.name).toBe("b50");
      expect(qqMessages[2].url).toContain("/v2/groups/grp-88/messages");
      expect(qqMessages[2].body.content).toBe("handled:group:b50:custom");
    } finally {
      harness.dispose();
      harness.db.close();
    }
  });

  it("handles defer + pendingNotice, async /v1/media + /v1/replies, msg_seq ordering, idempotency, and fallbackText", async () => {
    const qqCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let capturedReplyToken = "";
    let mediaUrlAttempted = "";
    let failMediaUpload = false;

    const harness = makeHarness(async (url, init) => {
      if (url === "https://bots.qq.com/app/getAppAccessToken") {
        return Response.json({ access_token: "tok", expires_in: 7200 });
      }
      if (url.endsWith("/files")) {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        if (typeof body.url === "string") mediaUrlAttempted = body.url;
        if (failMediaUpload) return new Response("upload fail", { status: 500 });
        return Response.json({ file_info: "qq_file_info_123" });
      }
      if (url.endsWith("/messages")) {
        qqCalls.push({ url, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
        return Response.json({ id: `m-${qqCalls.length}` });
      }
      if (url === "https://arc.example.com/api/bot/gateway") {
        const env = JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope;
        capturedReplyToken = env.reply.token;
        return Response.json({
          action: "defer",
          pendingNotice: {
            delayMs: 250,
            message: { type: "text", text: "正在同步最新 B50，请稍候…" },
          },
        }, { status: 202 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      harness.repo.upsertBot({
        id: "qq-main",
        platform: "qq",
        credentials: { appId: "100", clientSecret: "sec-1234567890" },
      });
      const { apiToken } = harness.repo.createWorker({
        id: "arconline",
        name: "ArcOnline",
        endpointUrl: "https://arc.example.com/api/bot/gateway",
        manifest: { namespace: "arc", commands: [{ name: "b50", aliases: ["/b50"] }] },
      });
      harness.repo.upsertGrant({ botId: "qq-main", workerId: "arconline", inboundMode: "commands" });

      // Trigger /b50
      const rawBody = JSON.stringify({
        op: 0,
        id: "evt-defer-1",
        t: "C2C_MESSAGE_CREATE",
        d: { id: "msg-defer-1", content: "/b50", author: { user_openid: "u-defer" } },
      });
      await harness.app.request("http://localhost/webhooks/qq/qq-main", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature-timestamp": "1750000000",
          "x-signature-ed25519": signQqBody("sec-1234567890", "1750000000", rawBody),
        },
        body: rawBody,
      });
      await harness.flush();
      expect(capturedReplyToken).toMatch(/^rpl_/);

      // Wait for pendingNotice to fire (msg_seq=1)
      await new Promise((r) => setTimeout(r, 320));
      expect(qqCalls).toHaveLength(1);
      expect(qqCalls[0].body.content).toBe("正在同步最新 B50，请稍候…");
      expect(qqCalls[0].body.msg_seq).toBe(1);

      // Upload PNG to /v1/media
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const mediaRes = await harness.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "image/png",
          "x-file-name": "b50.png",
        },
        body: pngBytes,
      });
      expect(mediaRes.status).toBe(201);
      const { mediaId } = await mediaRes.json() as { mediaId: string };

      // Another worker cannot steal this mediaId or replyToken
      const { apiToken: otherToken } = harness.repo.createWorker({ id: "other", name: "Other" });
      const stealRes = await harness.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${otherToken}`, "content-type": "application/json" },
        body: JSON.stringify({ replyToken: capturedReplyToken, message: { type: "text", text: "hijack" } }),
      });
      expect(stealRes.status).toBe(403);

      // Real async reply with Idempotency-Key -> msg_seq=2
      const replyReq = () => harness.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
          "idempotency-key": "job-123-delivery",
        },
        body: JSON.stringify({
          replyToken: capturedReplyToken,
          message: {
            type: "media",
            mediaType: "image",
            media: { mediaId },
            text: "PTT 12.956",
            fallbackText: "Text B50 fallback",
          },
        }),
      });

      const firstReply = await replyReq();
      expect(firstReply.status).toBe(200);
      expect(await firstReply.json()).toMatchObject({ ok: true, seq: 2 });
      expect(qqCalls).toHaveLength(2);
      expect(qqCalls[1].body.msg_type).toBe(7);
      expect(qqCalls[1].body.msg_seq).toBe(2);
      expect(mediaUrlAttempted).toMatch(/^https:\/\/bot\.example\.com\/media\//);

      // Verify signed /media/:token endpoint serves the uploaded bytes
      const mediaPath = new URL(mediaUrlAttempted).pathname;
      const fetchedMedia = await harness.app.request(`http://localhost${mediaPath}`);
      expect(fetchedMedia.status).toBe(200);
      expect(fetchedMedia.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await fetchedMedia.arrayBuffer())).toEqual(pngBytes);

      // Duplicate Idempotency-Key returns cached result without calling QQ again
      const dupReply = await replyReq();
      expect(dupReply.status).toBe(200);
      expect(await dupReply.json()).toMatchObject({ ok: true, seq: 2 });
      expect(qqCalls).toHaveLength(2);

      // Media upload failure falls back cleanly to fallbackText (msg_seq=3)
      failMediaUpload = true;
      const fallbackRes = await harness.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          replyToken: capturedReplyToken,
          message: {
            type: "media",
            mediaType: "image",
            media: { mediaId },
            text: "PTT 12.956",
            fallbackText: "Text B50 fallback",
          },
        }),
      });
      expect(fallbackRes.status).toBe(200);
      expect(await fallbackRes.json()).toMatchObject({ ok: true, seq: 3, fallbackUsed: true });
      expect(qqCalls[2].body.msg_type).toBe(0);
      expect(qqCalls[2].body.content).toBe("Text B50 fallback");
    } finally {
      harness.dispose();
      harness.db.close();
    }
  });

  it("supports Telegram webhook secret verification, @BotName stripping, multipart photo delivery, sync, and visibility matrix", async () => {
    const tgCalls: Array<{ method: string; body: unknown }> = [];
    const harness = makeHarness(async (url, init) => {
      if (url.startsWith("https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWX/")) {
        const method = url.split("/").pop()!;
        const body = init?.body instanceof FormData
          ? { formKeys: [...init.body.keys()], chatId: init.body.get("chat_id"), caption: init.body.get("caption") }
          : JSON.parse(String(init?.body || "{}"));
        tgCalls.push({ method, body });
        return Response.json({ ok: true, result: { message_id: 900 + tgCalls.length } });
      }
      if (url === "https://blog.example.com/bot") {
        const env = JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope;
        return Response.json({
          action: "reply",
          messages: [{ type: "text", text: `blog:${env.event.command?.name}:${env.event.sender.username}` }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      harness.repo.upsertBot({
        id: "tg-main",
        platform: "telegram",
        label: "Telegram 主力",
        credentials: {
          botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWX",
          webhookSecret: "tg-secret-token-1234",
          botUsername: "example_bot",
        },
      });
      const { apiToken: blogToken } = harness.repo.createWorker({
        id: "blog",
        name: "Blog",
        endpointUrl: "https://blog.example.com/bot",
        manifest: {
          namespace: "blog",
          commands: [{ name: "stats", aliases: ["/stats"], description: "博客统计", scenes: ["c2c", "group"] }],
        },
      });
      const { apiToken: hiddenToken } = harness.repo.createWorker({
        id: "hidden",
        name: "Hidden",
        endpointUrl: "https://hidden.example.com/bot",
        manifest: { namespace: "hidden", commands: [{ name: "secret", aliases: ["/secret"] }] },
      });

      // Only grant `blog` visibility to `tg-main` (including proactive push)
      harness.repo.upsertGrant({
        botId: "tg-main",
        workerId: "blog",
        inboundMode: "commands",
        exposeAliases: true,
        allowedScenes: ["c2c", "group"],
        allowProactive: true,
        proactiveScenes: ["c2c"],
      });

      // /v1/bots respects visibility matrix
      const blogBots = await harness.app.request("http://localhost/v1/bots", {
        headers: { authorization: `Bearer ${blogToken}` },
      });
      expect(await blogBots.json()).toEqual({
        bots: [{
          id: "tg-main",
          platform: "telegram",
          label: "Telegram 主力",
          inboundMode: "commands",
          allowedScenes: ["c2c", "group"],
          allowProactive: true,
          proactiveScenes: ["c2c"],
        }],
      });

      const hiddenBots = await harness.app.request("http://localhost/v1/bots", {
        headers: { authorization: `Bearer ${hiddenToken}` },
      });
      expect(await hiddenBots.json()).toEqual({ bots: [] });

      // Wrong webhook secret is rejected
      const badHook = await harness.app.request("http://localhost/webhooks/telegram/tg-main", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong" },
        body: JSON.stringify({ update_id: 1 }),
      });
      expect(badHook.status).toBe(401);

      // Valid group message `/stats@example_bot` strips @botUsername and routes to `blog`
      const okHook = await harness.app.request("http://localhost/webhooks/telegram/tg-main", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-secret-token-1234" },
        body: JSON.stringify({
          update_id: 42,
          message: {
            message_id: 77,
            from: { id: 555, first_name: "Alice", username: "alice" },
            chat: { id: -100123, type: "supergroup" },
            text: "/stats@example_bot",
          },
        }),
      });
      expect(okHook.status).toBe(200);
      await harness.flush();
      expect(tgCalls[0]).toMatchObject({
        method: "sendMessage",
        body: {
          chat_id: "-100123",
          text: "blog:stats:alice",
          reply_parameters: { message_id: 77, allow_sending_without_reply: true },
        },
      });

      // Proactive push with uploaded image uses sendPhoto multipart; forbidden for `hidden` and forbidden for `group`
      const mediaRes = await harness.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${blogToken}`, "content-type": "image/png" },
        body: Buffer.from([1, 2, 3, 4]),
      });
      const { mediaId } = await mediaRes.json() as { mediaId: string };

      const pushOk = await harness.app.request("http://localhost/v1/bots/tg-main/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${blogToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "555",
          message: { type: "media", mediaType: "image", media: { mediaId }, text: "Daily chart" },
        }),
      });
      expect(pushOk.status).toBe(200);
      expect(tgCalls[1]).toMatchObject({
        method: "sendPhoto",
        body: { chatId: "555", caption: "Daily chart" },
      });

      const pushForbiddenScene = await harness.app.request("http://localhost/v1/bots/tg-main/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${blogToken}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "group", targetId: "-100123", message: { type: "text", text: "hi" } }),
      });
      expect(pushForbiddenScene.status).toBe(403);

      const pushForbiddenWorker = await harness.app.request("http://localhost/v1/bots/tg-main/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${hiddenToken}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "c2c", targetId: "555", message: { type: "text", text: "hi" } }),
      });
      expect(pushForbiddenWorker.status).toBe(403);

      // Sync Telegram webhook + commands via Admin API
      const syncRes = await harness.app.request("http://localhost/admin/bots/tg-main/sync", {
        method: "POST",
        headers: ADMIN_AUTH,
      });
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({ ok: true, webhookSynced: true, commandsSynced: 3 });
      expect(tgCalls.some((c) => c.method === "setWebhook")).toBe(true);
      expect(tgCalls.some((c) => c.method === "setMyCommands")).toBe(true);
    } finally {
      harness.dispose();
      harness.db.close();
    }
  });

  it("isolates command collisions via commandPrefix override, priority arbitration, and exposeAliases=false", async () => {
    const dispatched: string[] = [];
    const harness = makeHarness(async (url, init) => {
      if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: { message_id: 1 } });
      const env = JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope;
      dispatched.push(`${url}:${env.event.command?.name}`);
      return Response.json({ action: "ignore" });
    });

    try {
      harness.repo.upsertBot({
        id: "tg-1",
        platform: "telegram",
        credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWX", webhookSecret: "secret-12345678" },
      });
      harness.repo.createWorker({
        id: "w1",
        name: "Worker One",
        endpointUrl: "https://w1.example.com/bot",
        manifest: { namespace: "one", commands: [{ name: "status", aliases: ["/status"] }] },
      });
      harness.repo.createWorker({
        id: "w2",
        name: "Worker Two",
        endpointUrl: "https://w2.example.com/bot",
        manifest: { namespace: "two", commands: [{ name: "status", aliases: ["/status"] }] },
      });

      // w1 has priority 10, w2 has priority 20 and custom prefix /ops with exposeAliases=false
      harness.repo.upsertGrant({ botId: "tg-1", workerId: "w1", priority: 10, exposeAliases: true });
      harness.repo.upsertGrant({ botId: "tg-1", workerId: "w2", priority: 20, commandPrefix: "/ops", exposeAliases: false });

      const previewRes = await harness.app.request("http://localhost/admin/bots/tg-1/routes", { headers: ADMIN_AUTH });
      const preview = await previewRes.json() as { routes: Array<{ trigger: string; workerId: string }>; conflicts: unknown[] };
      expect(preview.conflicts).toEqual([]);
      expect(preview.routes.map((r) => `${r.trigger}->${r.workerId}`)).toEqual([
        "/one->w1",
        "/status->w1",
        "/ops->w2",
      ]);

      const sendTg = async (updateId: number, text: string) => {
        await harness.app.request("http://localhost/webhooks/telegram/tg-1", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
          body: JSON.stringify({
            update_id: updateId,
            message: { message_id: updateId, from: { id: 1 }, chat: { id: 1, type: "private" }, text },
          }),
        });
        await harness.flush();
      };

      await sendTg(1, "/status");
      await sendTg(2, "/ops status");
      expect(dispatched).toEqual([
        "https://w1.example.com/bot:status",
        "https://w2.example.com/bot:status",
      ]);
    } finally {
      harness.dispose();
      harness.db.close();
    }
  });

  it("suppresses pendingNotice when async reply arrives early, enforces media limits & SSRF guards, and deduplicates webhook events", async () => {
    const tgSent: Array<{ text?: string }> = [];
    let replyToken = "";
    let workerCalls = 0;

    const harness = makeHarness(async (url, init) => {
      if (url.startsWith("https://api.telegram.org/")) {
        tgSent.push(JSON.parse(String(init?.body || "{}")) as { text?: string });
        return Response.json({ ok: true, result: { message_id: tgSent.length } });
      }
      if (url === "https://fast.example.com/hook") {
        workerCalls++;
        const env = JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope;
        replyToken = env.reply.token;
        return Response.json({
          action: "defer",
          pendingNotice: { delayMs: 250, message: { type: "text", text: "should-be-cancelled" } },
        }, { status: 202 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }, { mediaMaxBytes: 16 });

    try {
      // SSRF guard blocks private/http worker URLs by default
      const ssrfRes = await harness.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "bad", name: "Bad", endpointUrl: "http://127.0.0.1:9000/hook" }),
      });
      expect(ssrfRes.status).toBe(400);

      harness.repo.upsertBot({
        id: "tg-fast",
        platform: "telegram",
        credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWX", webhookSecret: "secret-12345678" },
      });
      const { apiToken } = harness.repo.createWorker({
        id: "fast",
        name: "Fast",
        endpointUrl: "https://fast.example.com/hook",
      });
      harness.repo.upsertGrant({ botId: "tg-fast", workerId: "fast", inboundMode: "default" });

      // Send same update_id twice -> worker should only be invoked once
      const sendUpdate = () => harness.app.request("http://localhost/webhooks/telegram/tg-fast", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
        body: JSON.stringify({
          update_id: 777,
          message: { message_id: 10, from: { id: 1 }, chat: { id: 1, type: "private" }, text: "hello default" },
        }),
      });
      await sendUpdate();
      await sendUpdate();
      await harness.flush();
      expect(workerCalls).toBe(1);

      // Reply immediately before 250ms delay -> pendingNotice must NOT fire
      const fastReply = await harness.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ replyToken, message: { type: "text", text: "done fast" } }),
      });
      expect(fastReply.status).toBe(200);
      await new Promise((r) => setTimeout(r, 320));
      expect(tgSent).toHaveLength(1);
      expect(tgSent[0].text).toBe("done fast");

      // Media validation: unsupported MIME -> 415, oversized -> 413
      const badMime = await harness.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "text/html" },
        body: "<svg/>",
      });
      expect(badMime.status).toBe(415);

      const tooBig = await harness.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "image/png" },
        body: Buffer.alloc(32),
      });
      expect(tooBig.status).toBe(413);

      // Revoking grant blocks further replies on that replyToken
      harness.repo.deleteGrant("tg-fast", "fast");
      const revoked = await harness.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ replyToken, message: { type: "text", text: "after revoke" } }),
      });
      expect(revoked.status).toBe(403);
    } finally {
      harness.dispose();
      harness.db.close();
    }
  });
});

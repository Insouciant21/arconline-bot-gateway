import { sign } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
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
  it("streams the disk media cache and cleans up incomplete uploads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-media-test-"));
    const gateway = makeHarness(async () => { throw new Error("Unexpected fetch"); }, { mediaDir: directory, mediaMaxBytes: 16 });
    const { apiToken } = gateway.repo.createWorker({ id: "media-worker", name: "Media worker" });
    const { mediaStore } = gateway;
    const upload = (body: Uint8Array) => gateway.app.request("/v1/media", {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/zip" },
      body,
    });
    try {
      const bytes = Uint8Array.of(1, 3, 5, 7, 9);
      const [accepted, tooLarge, empty] = await Promise.all([
        upload(bytes), upload(new Uint8Array(17)), upload(new Uint8Array()),
      ]);
      expect(accepted.status).toBe(201);
      expect(tooLarge.status).toBe(413);
      expect(empty.status).toBe(400);
      const { mediaId } = await accepted.json() as { mediaId: string };
      expect(await readdir(directory)).toEqual([mediaId]);

      const interrupted = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(bytes); },
        pull(controller) { controller.error(new Error("interrupted upload")); },
      });
      await expect(mediaStore.putStream({
        workerId: "media-worker", contentType: "application/zip", stream: interrupted,
      })).rejects.toThrow("interrupted upload");
      expect(await readdir(directory)).toEqual([mediaId]);
      expect(await mediaStore.getForWorker(mediaId, "other-worker")).toBeNull();

      const url = `/media/${mediaStore.signDownloadToken(mediaId)}`;
      const head = await gateway.app.request(url, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(head.body).toBeNull();
      const download = await gateway.app.request(url);
      expect(download.headers.get("cache-control")).toBe("private, no-store");
      expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);

      const canceled = await gateway.app.request(url);
      await canceled.body?.cancel();
      await rm(join(directory, mediaId));
      expect((await gateway.app.request(url, { method: "HEAD" })).status).toBe(404);
      expect((await gateway.app.request(url)).status).toBe(404);
    } finally {
      gateway.dispose();
      gateway.db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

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
          mentions: [{ id: "999", is_you: true, bot: true }],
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
        const request = new Request(url, init);
        const form = request.headers.get("content-type")?.startsWith("multipart/form-data") ? await request.formData() : null;
        const body = form
          ? { formKeys: [...form.keys()], chatId: form.get("chat_id"), caption: form.get("caption") }
          : await request.json();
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

  it("covers R1 regressions: duplicate bot 409, exclusive isolation, prefixed scene checks, partial Telegram media, health-only ping, idempotency conflict, and per-scene routing", async () => {
    const dispatched: string[] = [];
    let tgPhotoCalls = 0;
    let tgTextCalls = 0;
    let failOverflowText = false;
    let syncedTgCommands: Array<{ command: string }> = [];

    const harness = makeHarness(async (url, init) => {
      if (url.startsWith("https://api.telegram.org/")) {
        const method = url.split("/").pop()!;
        if (method === "sendPhoto") {
          tgPhotoCalls++;
          return Response.json({ ok: true, result: { message_id: 500 + tgPhotoCalls } });
        }
        if (method === "sendMessage") {
          tgTextCalls++;
          if (failOverflowText) return new Response("rate limited", { status: 429 });
          return Response.json({ ok: true, result: { message_id: 600 + tgTextCalls } });
        }
        if (method === "setMyCommands") {
          const body = JSON.parse(String(init?.body || "{}")) as { commands: Array<{ command: string }> };
          syncedTgCommands = body.commands;
        }
        return Response.json({ ok: true, result: true });
      }
      if (url === "https://excl.example.com/hook/") {
        const headers = new Headers(init?.headers);
        if (headers.get("x-gateway-action") === "ping") {
          return Response.json({ ok: true }); // health-only ping must preserve existing manifest
        }
        const env = JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope;
        dispatched.push(`excl:${env.event.scene}:${env.event.command?.name ?? "raw"}`);
        if (env.event.text === "/six") {
          return Response.json({
            action: "reply",
            messages: Array.from({ length: 6 }, (_, i) => ({ type: "text", text: `line-${i}` })),
          });
        }
        return Response.json({ action: "ignore" });
      }
      if (url === "https://other.example.com/hook") {
        const env = JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope;
        dispatched.push(`other:${env.event.scene}:${env.event.command?.name ?? "raw"}`);
        return Response.json({ action: "ignore" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    try {
      // 1. Duplicate Bot ID creation returns 409 instead of overwriting platform/credentials
      const firstBot = await harness.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "shared-bot",
          platform: "telegram",
          credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWX", webhookSecret: "secret-12345678", botUsername: "my_bot" },
        }),
      });
      expect(firstBot.status).toBe(201);
      const dupBot = await harness.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "shared-bot",
          platform: "qq",
          credentials: { appId: "999", clientSecret: "qq-secret" },
        }),
      });
      expect(dupBot.status).toBe(409);
      expect(harness.repo.getBot("shared-bot")?.platform).toBe("telegram");

      // 2. Trailing slash in worker endpointUrl is preserved & health-only ping preserves manifest
      const wRes = await harness.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "excl",
          name: "Exclusive Worker",
          endpointUrl: "https://excl.example.com/hook/",
          manifest: {
            namespace: "daily",
            commands: [
              { name: "status", aliases: ["/status"], scenes: ["group"] },
              { name: "check-in", aliases: ["/check-in"], scenes: ["c2c"] },
            ],
          },
        }),
      });
      expect(wRes.status).toBe(201);
      const { credentials: { apiToken } } = await wRes.json() as { credentials: { apiToken: string } };
      expect(harness.repo.getWorker("excl")?.endpointUrl).toBe("https://excl.example.com/hook/");

      const pingRes = await harness.app.request("http://localhost/admin/workers/excl/ping", {
        method: "POST",
        headers: ADMIN_AUTH,
      });
      expect(pingRes.status).toBe(200);
      expect(harness.repo.getWorker("excl")?.manifest?.commands).toHaveLength(2);

      // 3. Explicit empty proactiveScenes when allowProactive=true is rejected
      const badGrant = await harness.app.request("http://localhost/admin/grants/shared-bot/excl", {
        method: "PUT",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          inboundMode: "exclusive",
          allowedScenes: ["c2c", "group"],
          allowProactive: true,
          proactiveScenes: [],
        }),
      });
      expect(badGrant.status).toBe(400);

      // Grant excl as exclusive in c2c + group (priority 1), and other as commands (priority 100)
      harness.repo.upsertGrant({
        botId: "shared-bot",
        workerId: "excl",
        inboundMode: "exclusive",
        allowedScenes: ["c2c", "group"],
        allowProactive: true,
        proactiveScenes: ["c2c"],
        priority: 1,
      });
      harness.repo.createWorker({
        id: "other",
        name: "Other",
        endpointUrl: "https://other.example.com/hook",
        manifest: { namespace: "oth", commands: [{ name: "weather", aliases: ["/weather"] }] },
      });
      harness.repo.upsertGrant({
        botId: "shared-bot",
        workerId: "other",
        inboundMode: "commands",
        allowedScenes: ["c2c"],
        priority: 100,
      });

      const sendTg = async (updateId: number, chatType: "private" | "supergroup", text: string) => {
        await harness.app.request("http://localhost/webhooks/telegram/shared-bot", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret-12345678" },
          body: JSON.stringify({
            update_id: updateId,
            message: { message_id: updateId, from: { id: 1 }, chat: { id: chatType === "private" ? 1 : -100, type: chatType }, text },
          }),
        });
        await harness.flush();
      };

      // Exclusive winner receives /weather instead of `other`
      await sendTg(10, "private", "/weather");
      expect(dispatched).toEqual(["excl:c2c:weather"]);

      // Group-only command `status` is blocked via `/daily status` AND `/status` in c2c, allowed in group
      await sendTg(11, "private", "/daily status");
      await sendTg(12, "private", "/status");
      expect(dispatched).toEqual(["excl:c2c:weather"]);
      await sendTg(13, "supergroup", "/daily status");
      expect(dispatched).toEqual(["excl:c2c:weather", "excl:group:status"]);

      // Command addressed to another bot `@another_bot` is ignored cleanly (not sent to exclusive worker)
      await sendTg(14, "supergroup", "/weather@another_bot");
      expect(dispatched).toEqual(["excl:c2c:weather", "excl:group:status"]);

      // Telegram sync omits unroutable hyphenated commands (`check-in`) instead of rewriting to `check_in`
      const syncRes = await harness.app.request("http://localhost/admin/bots/shared-bot/sync", {
        method: "POST",
        headers: ADMIN_AUTH,
      });
      expect(syncRes.status).toBe(200);
      expect(syncedTgCommands.map((c) => c.command)).not.toContain("check_in");
      expect(syncedTgCommands.map((c) => c.command)).toContain("daily");

      // Sync reply allows 6 messages on Telegram (honoring advertised maxMessages=20)
      const prevTextCalls = tgTextCalls;
      await sendTg(15, "private", "/six");
      expect(tgTextCalls - prevTextCalls).toBe(6);

      // Telegram partial failure (sendPhoto succeeds, >1024-char overflow sendMessage fails) returns terminal 200
      // with partial=true and does NOT replay sendPhoto on same Idempotency-Key retry or send fallbackText.
      const mediaRes = await harness.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "image/png" },
        body: Buffer.from([1, 2, 3, 4]),
      });
      const { mediaId } = await mediaRes.json() as { mediaId: string };
      failOverflowText = true;
      const longText = "x".repeat(1100);
      const pushLong = () => harness.app.request("http://localhost/v1/bots/shared-bot/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
          "idempotency-key": "tg-partial-1",
        },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "1",
          message: { type: "media", mediaType: "image", media: { mediaId }, text: longText, fallbackText: "should-not-send" },
        }),
      });
      const p1 = await pushLong();
      expect(p1.status).toBe(200);
      expect(await p1.json()).toMatchObject({ ok: true, partial: true });
      expect(tgPhotoCalls).toBe(1);

      // Replaying same Idempotency-Key returns cached partial result without sending photo again
      const p2 = await pushLong();
      expect(p2.status).toBe(200);
      expect(tgPhotoCalls).toBe(1);

      // Reusing same Idempotency-Key with a DIFFERENT targetId returns 409 Conflict
      const conflict = await harness.app.request("http://localhost/v1/bots/shared-bot/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
          "idempotency-key": "tg-partial-1",
        },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "999",
          message: { type: "text", text: "different target" },
        }),
      });
      expect(conflict.status).toBe(409);

      // Per-scene routing preview: disjoint scenes (c2c vs group) report zero conflicts
      harness.repo.upsertGrant({ botId: "shared-bot", workerId: "excl", inboundMode: "commands", allowedScenes: ["group"] });
      harness.repo.upsertGrant({
        botId: "shared-bot",
        workerId: "other",
        inboundMode: "commands",
        allowedScenes: ["c2c"],
      });
      harness.repo.updateWorker("other", {
        manifest: { namespace: "oth", commands: [{ name: "status", aliases: ["/status"] }] },
      });
      const previewRes = await harness.app.request("http://localhost/admin/bots/shared-bot/routes", { headers: ADMIN_AUTH });
      const preview = await previewRes.json() as { conflicts: unknown[] };
      expect(preview.conflicts).toEqual([]);
    } finally {
      harness.dispose();
      harness.db.close();
    }
  });

  it("streams live admin snapshots over SSE on mutations, emits heartbeats, enforces stream cap, and closes on logout/dispose", async () => {
    const gateway = createGatewayApp({
      config: testConfig(),
      sseHeartbeatMs: 40,
      maxSseClients: 2,
    });
    const decoder = new TextDecoder();

    async function readNextChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
      const result = await reader.read();
      if (result.done) return "";
      return decoder.decode(result.value, { stream: true });
    }

    function parseSnapshotEvent(raw: string): {
      version: number;
      reason: string;
      bots: Array<{ id: string }>;
      workers: Array<{ id: string }>;
      grants: Array<{ botId: string; workerId: string }>;
    } {
      const dataLine = raw
        .split("\n")
        .find((line) => line.startsWith("data: "));
      expect(dataLine).toBeTruthy();
      return JSON.parse(dataLine!.slice("data: ".length));
    }

    try {
      // Unauthenticated and cross-site SSE requests are rejected.
      const unauth = await gateway.app.request("http://localhost/admin/events");
      expect(unauth.status).toBe(401);

      const crossSite = await gateway.app.request("http://localhost/admin/events", {
        headers: { ...ADMIN_AUTH, "sec-fetch-site": "cross-site" },
      });
      expect(crossSite.status).toBe(403);

      // Login with cookie session and open SSE stream.
      const loginRes = await gateway.app.request("http://localhost/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: "test-admin-secret" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];

      const sseRes = await gateway.app.request("http://localhost/admin/events", {
        headers: { cookie, accept: "text/event-stream" },
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
      expect(sseRes.headers.get("cache-control")).toContain("no-transform");
      expect(gateway.adminEvents.clientCount).toBe(1);

      const reader = sseRes.body!.getReader();
      const initialChunk = await readNextChunk(reader);
      expect(initialChunk).toContain("event: snapshot");
      const initial = parseSnapshotEvent(initialChunk);
      expect(initial.reason).toBe("initial");
      expect(initial.bots).toEqual([]);

      // Wait for at least one heartbeat comment frame.
      const hbChunk = await readNextChunk(reader);
      expect(hbChunk).toContain(": ping");

      // Helper to read until next snapshot frame (skipping heartbeat pings).
      async function readNextSnapshot() {
        for (let i = 0; i < 20; i++) {
          const chunk = await readNextChunk(reader);
          if (chunk.includes("event: snapshot")) {
            return parseSnapshotEvent(chunk);
          }
        }
        throw new Error("Timed out waiting for snapshot event");
      }

      // Create Bot -> triggers live snapshot.
      const botRes = await gateway.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "live-qq",
          platform: "qq",
          credentials: { appId: "123", clientSecret: "secret-1234567890" },
        }),
      });
      expect(botRes.status).toBe(201);
      const afterBot = await readNextSnapshot();
      expect(afterBot.reason).toBe("bots");
      expect(afterBot.bots.map((b) => b.id)).toEqual(["live-qq"]);

      // Create Worker -> triggers live snapshot.
      const workerRes = await gateway.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "live-wrk", name: "Live Worker" }),
      });
      expect(workerRes.status).toBe(201);
      const afterWorker = await readNextSnapshot();
      expect(afterWorker.reason).toBe("workers");
      expect(afterWorker.workers.map((w) => w.id)).toEqual(["live-wrk"]);

      // Upsert Grant -> triggers live snapshot.
      const grantRes = await gateway.app.request("http://localhost/admin/grants/live-qq/live-wrk", {
        method: "PUT",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ enabled: true, inboundMode: "commands", allowedScenes: ["c2c"] }),
      });
      expect(grantRes.status).toBe(200);
      const afterGrant = await readNextSnapshot();
      expect(afterGrant.reason).toBe("grants");
      expect(afterGrant.grants).toHaveLength(1);

      // Delete Bot -> cascades grant removal in the same snapshot.
      const delBot = await gateway.app.request("http://localhost/admin/bots/live-qq", {
        method: "DELETE",
        headers: ADMIN_AUTH,
      });
      expect(delBot.status).toBe(200);
      const afterDelete = await readNextSnapshot();
      expect(afterDelete.reason).toBe("bots");
      expect(afterDelete.bots).toEqual([]);
      expect(afterDelete.grants).toEqual([]);

      // Enforce maxSseClients cap (2 allowed, 3rd gets 429).
      const bearerStream = await gateway.app.request("http://localhost/admin/events", { headers: ADMIN_AUTH });
      expect(bearerStream.status).toBe(200);
      expect(gateway.adminEvents.clientCount).toBe(2);

      const overflow = await gateway.app.request("http://localhost/admin/events", { headers: ADMIN_AUTH });
      expect(overflow.status).toBe(429);
      expect(overflow.headers.get("retry-after")).toBe("5");

      // Logout immediately closes the cookie-session SSE stream without affecting the bearer stream.
      const logoutRes = await gateway.app.request("http://localhost/admin/logout", {
        method: "POST",
        headers: { cookie },
      });
      expect(logoutRes.status).toBe(200);
      expect(gateway.adminEvents.clientCount).toBe(1);
      // Drain until EOF on logged-out stream.
      let ended = false;
      for (let i = 0; i < 10; i++) {
        const res = await reader.read();
        if (res.done) {
          ended = true;
          break;
        }
      }
      expect(ended).toBe(true);

      // Disposing closes remaining bearer stream cleanly.
      const bearerReader = bearerStream.body!.getReader();
      gateway.dispose();
      expect(gateway.adminEvents.clientCount).toBe(0);
      let bearerEnded = false;
      for (let i = 0; i < 10; i++) {
        const res = await bearerReader.read();
        if (res.done) {
          bearerEnded = true;
          break;
        }
      }
      expect(bearerEnded).toBe(true);
    } finally {
      gateway.dispose();
      gateway.db.close();
    }
  });

  it("compresses static Admin UI assets with brotli/gzip and respects q=0 negotiation", async () => {
    const gateway = createGatewayApp({ config: testConfig() });
    try {
      const plain = await gateway.app.request("http://localhost/admin");
      expect(plain.status).toBe(200);
      expect(plain.headers.get("content-encoding")).toBeNull();
      expect(plain.headers.get("vary")).toBe("Accept-Encoding");
      const plainHtml = await plain.text();
      expect(plainHtml).toContain("<!DOCTYPE html>");

      const br = await gateway.app.request("http://localhost/admin", {
        headers: { "accept-encoding": "gzip, deflate, br" },
      });
      expect(br.status).toBe(200);
      expect(br.headers.get("content-encoding")).toBe("br");
      expect(br.headers.get("vary")).toBe("Accept-Encoding");
      const brDecoded = brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString("utf8");
      expect(brDecoded).toBe(plainHtml);

      const gz = await gateway.app.request("http://localhost/admin", {
        headers: { "accept-encoding": "br;q=0, gzip" },
      });
      expect(gz.status).toBe(200);
      expect(gz.headers.get("content-encoding")).toBe("gzip");
      expect(gz.headers.get("vary")).toBe("Accept-Encoding");
      const gzDecoded = gunzipSync(Buffer.from(await gz.arrayBuffer())).toString("utf8");
      expect(gzDecoded).toBe(plainHtml);

      const preferred = await gateway.app.request("http://localhost/admin", {
        headers: { "accept-encoding": "br;q=0.2, gzip;q=0.8" },
      });
      expect(preferred.headers.get("content-encoding")).toBe("gzip");

      const identity = await gateway.app.request("http://localhost/admin", {
        headers: { "accept-encoding": "br;q=0, gzip;q=0" },
      });
      expect(identity.headers.get("content-encoding")).toBeNull();
      expect(await identity.text()).toBe(plainHtml);
    } finally {
      gateway.dispose();
      gateway.db.close();
    }
  });
});

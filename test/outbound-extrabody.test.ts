import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { validateOutboundMessage } from "../src/protocol/types.js";

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };

function baseConfig(): GatewayConfig {
  return {
    port: 8787,
    host: "127.0.0.1",
    publicBaseUrl: null,
    adminSecret: "test-admin-secret",
    masterKey: "test-master-key-0123456789",
    mediaSigningKey: "test-media-signing-key-0123456789",
    dbPath: ":memory:",
    mediaDir: null,
    mediaTtlMs: 300_000,
    mediaMaxBytes: 50 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
  };
}

describe("Outbound extraBody pass-through and expanded media types", () => {
  it("validateOutboundMessage validates extraBody safely and accepts video/voice mediaType", () => {
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: { parse_mode: "HTML" } })).toEqual({
      type: "text", text: "hi", extraBody: { parse_mode: "HTML" },
    });
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: {} })).toEqual({ type: "text", text: "hi" });
    expect(validateOutboundMessage({ type: "media", mediaType: "video", media: { url: "https://cdn.example.com/a.mp4" }, extraBody: { duration: 10 } })).toEqual({
      type: "media", mediaType: "video", media: { url: "https://cdn.example.com/a.mp4" }, extraBody: { duration: 10 },
    });
    expect(validateOutboundMessage({ type: "media", mediaType: "voice", media: { url: "https://cdn.example.com/a.ogg" } })?.type).toBe("media");
    expect(validateOutboundMessage({ type: "media", mediaType: "audio", media: { fileId: "AUDIO123" } })).toEqual({
      type: "media", mediaType: "audio", media: { fileId: "AUDIO123" },
    });

    // Reject invalid extraBody
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: [] })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: null })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: "str" })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: { "bad-key!": 1 } })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: { [ "constructor" ]: {} } })).toBeNull();
    const bigStr = "x".repeat(40_000);
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: { payload: bigStr } })).toBeNull();
    // Multibyte UTF-8 size is measured in bytes (32 KiB), not UTF-16 code units:
    // 10_900 * 3 + 8 = 32_708 bytes (< 32_768 -> allowed); 11_000 * 3 + 8 = 33_008 bytes (> 32_768 -> rejected).
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: { k: "汉".repeat(10_900) } })).not.toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", extraBody: { k: "汉".repeat(11_000) } })).toBeNull();
    // __proto__ via JSON.parse
    expect(validateOutboundMessage(JSON.parse('{"type":"text","text":"hi","extraBody":{"__proto__":{"polluted":true}}}')))
      .toBeNull();
  });

  it("QQ merges extraBody (keyboard, message_reference) without allowing msg_type/msg_id/msg_seq/content override, and maps video/voice file_type", async () => {
    const uploadedFiles: Array<Record<string, unknown>> = [];
    const sentMessages: Array<Record<string, unknown>> = [];
    const chunkedPrepares: Array<Record<string, unknown>> = [];
    const partFinishes: Array<Record<string, unknown>> = [];
    const presignedPuts: Array<{ url: string; bytes: number }> = [];
    const h = createGatewayApp({
      config: baseConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        if (url === "https://cdn.example.com/voice.silk") {
          return new Response(new Uint8Array([1, 2, 3, 4, 5]), { headers: { "content-type": "audio/silk" } });
        }
        if (url.startsWith("https://cos.accelerate.myqcloud.com/")) {
          const body = await new Response(init?.body).arrayBuffer();
          presignedPuts.push({ url, bytes: body.byteLength });
          return new Response("", { status: 200 });
        }
        if (url.endsWith("/upload_prepare")) {
          const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          chunkedPrepares.push(body);
          return Response.json({
            upload_id: "UP_" + chunkedPrepares.length,
            block_size: "5242880",
            parts: [{ index: 0, presigned_url: "https://cos.accelerate.myqcloud.com/put?partNumber=1", block_size: "5242880" }],
          });
        }
        if (url.endsWith("/upload_part_finish")) {
          partFinishes.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return Response.json({});
        }
        if (url.endsWith("/files")) {
          uploadedFiles.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return Response.json({ file_info: `FI_${uploadedFiles.length}` });
        }
        if (url.endsWith("/messages")) {
          sentMessages.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return Response.json({ id: `m-${sentMessages.length}` });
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
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      // 1. Text with keyboard + attempted msg_id/msg_seq/content override
      const r1 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "u1",
          message: {
            type: "text",
            text: "签到结果",
            extraBody: {
              keyboard: { id: "1070001" },
              msg_id: "FORGED_MSG_ID",
              msg_seq: 999,
              content: "forged content",
              msg_type: 99,
            },
          },
        }),
      });
      expect(r1.status).toBe(200);
      expect(sentMessages[0]).toEqual({
        keyboard: { id: "1070001" },
        msg_type: 0,
        content: "签到结果",
      });

      // 2. Upload video via mediaId binary -> file_type=2, file_name auto fallback, msg_type=7, extraBody message_reference
      const mediaRes = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "video/mp4", "x-file-name": "clip.mp4" },
        body: Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]),
      });
      expect(mediaRes.status).toBe(201);
      const { mediaId } = await mediaRes.json() as { mediaId: string };

      const r2 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "u1",
          message: {
            type: "media", mediaType: "video", media: { mediaId },
            extraBody: { message_reference: { message_id: "REFIDX_1" }, msg_id: "EVIL", media: { file_info: "EVIL" } },
          },
        }),
      });
      expect(r2.status).toBe(200);
      expect(uploadedFiles[0]).toMatchObject({ file_type: 2, srv_send_msg: false, file_name: "clip.mp4" });
      expect(sentMessages[1]).toEqual({
        message_reference: { message_id: "REFIDX_1" },
        msg_type: 7,
        media: { file_info: "FI_1" },
      });

      // 3. Voice via URL -> downloaded by gateway then uploaded via chunked upload with file_type=3 (not file_type 4, no URL pull)
      const r3 = await h.app.request("http://localhost/v1/bots/qq/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "u1",
          message: { type: "media", mediaType: "voice", media: { url: "https://cdn.example.com/voice.silk" } },
        }),
      });
      expect(r3.status).toBe(200);
      expect(chunkedPrepares).toHaveLength(1);
      expect(chunkedPrepares[0]).toMatchObject({ file_type: 3, file_name: "voice.silk", file_size: "5" });
      expect(presignedPuts).toHaveLength(1);
      expect(partFinishes).toHaveLength(1);
      expect(uploadedFiles[1]).toMatchObject({ file_type: 3, upload_id: "UP_1", file_name: "voice.silk", srv_send_msg: false });
      expect(uploadedFiles[1]!.url).toBeUndefined();
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("Telegram maps mediaType video/voice to sendVideo/sendVoice and merges extraBody into JSON and multipart without overriding chat_id/caption/reply", async () => {
    const calls: Array<{ method: string; isForm: boolean; json?: Record<string, unknown>; formEntries?: Array<[string, string]> }> = [];
    const h = createGatewayApp({
      config: baseConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          const method = url.split("/").pop()!;
          const request = new Request(url, init);
          if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
            const entries: Array<[string, string]> = [];
            for (const [k, v] of await request.formData()) {
              entries.push([k, typeof v === "string" ? v : `<blob:${(v as Blob).size}:${(v as Blob).type}>`]);
            }
            calls.push({ method, isForm: true, formEntries: entries });
          } else {
            calls.push({ method, isForm: false, json: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
          }
          return Response.json({ ok: true, result: { message_id: 10 } });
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
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "tg", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const push = (message: Record<string, unknown>) =>
        h.app.request("http://localhost/v1/bots/tg/messages", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ scene: "c2c", targetId: "123", message }),
        });

      // 1. Video via URL JSON -> sendVideo with duration/supports_streaming/reply_markup, no chat_id override
      const r1 = await push({
        type: "media", mediaType: "video", media: { url: "https://cdn.example.com/a.mp4" }, text: "看视频",
        extraBody: { duration: 15, supports_streaming: true, reply_markup: { inline_keyboard: [[{ text: "打开", url: "https://example.com" }]] }, chat_id: "999999", video: "forged" },
      });
      expect(r1.status).toBe(200);
      expect(calls[0]!.method).toBe("sendVideo");
      expect(calls[0]!.json).toEqual({
        duration: 15,
        supports_streaming: true,
        reply_markup: { inline_keyboard: [[{ text: "打开", url: "https://example.com" }]] },
        chat_id: "123",
        video: "https://cdn.example.com/a.mp4",
        caption: "看视频",
      });

      // 2. Voice via uploaded mediaId multipart -> sendVoice with voice field and JSON-encoded reply_markup
      const mRes = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "audio/ogg" },
        body: Buffer.from("OggS-fake-opus"),
      });
      expect(mRes.status).toBe(201);
      const { mediaId } = await mRes.json() as { mediaId: string };
      const r2 = await push({
        type: "media", mediaType: "voice", media: { mediaId },
        extraBody: { duration: 3, caption: "forged caption", reply_markup: { keyboard: [[{ text: "hi" }]] } },
      });
      expect(r2.status).toBe(200);
      expect(calls[1]!.method).toBe("sendVoice");
      const map = new Map(calls[1]!.formEntries!);
      expect(map.get("chat_id")).toBe("123");
      expect(map.has("caption")).toBe(false);
      expect(map.get("duration")).toBe("3");
      expect(map.get("reply_markup")).toBe('{"keyboard":[[{"text":"hi"}]]}');
      expect(map.get("voice")).toMatch(/^<blob:\d+:audio\/ogg>$/);

      // 3. Text with parse_mode / entities / link_preview_options
      const r3 = await push({ type: "text", text: "链接", extraBody: { entities: [{ type: "text_link", offset: 0, length: 2, url: "https://example.com" }], text: "bad" } });
      expect(r3.status).toBe(200);
      expect(calls[2]!.method).toBe("sendMessage");
      expect(calls[2]!.json).toEqual({ entities: [{ type: "text_link", offset: 0, length: 2, url: "https://example.com" }], chat_id: "123", text: "链接" });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("POST /v1/media allows video/audio MIME and >10MiB files under new default 50MiB limit while rejecting text/html and svg", async () => {
    const h = createGatewayApp({ config: { ...baseConfig(), mediaMaxBytes: 50 * 1024 * 1024 } });
    try {
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      const upload = (ct: string, bytes: number) =>
        h.app.request("http://localhost/v1/media", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": ct },
          body: Buffer.alloc(bytes, 1),
        });

      expect((await upload("video/mp4", 128)).status).toBe(201);
      expect((await upload("audio/ogg; codecs=opus", 128)).status).toBe(201);
      expect((await upload("image/svg+xml", 128)).status).toBe(415);
      expect((await upload("text/html", 128)).status).toBe(415);
      expect((await upload("application/javascript", 128)).status).toBe(415);
      // 11 MiB > old 10MiB default, must pass now
      expect((await upload("video/mp4", 11 * 1024 * 1024)).status).toBe(201);
      // 50 MiB + 1 byte -> 413 MEDIA_TOO_LARGE
      expect((await upload("video/mp4", 50 * 1024 * 1024 + 1)).status).toBe(413);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

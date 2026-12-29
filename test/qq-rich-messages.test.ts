import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { deriveEd25519Keys, verifyWebhookSignature } from "../src/crypto/qq-ed25519.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";
import { validateOutboundMessage } from "../src/protocol/types.js";

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };
const QQ_SECRET = "qq-secret-abcdef123456";

function testConfig(): GatewayConfig {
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
    mediaMaxBytes: 5 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
  };
}

function makeQqHarness(fetchHandler: (url: string, init?: RequestInit) => Promise<Response>) {
  const pending: Promise<void>[] = [];
  const nowMs = 1_750_000_000_000;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
    fetchHandler(input instanceof Request ? input.url : String(input), init)) as typeof fetch;
  const gateway = createGatewayApp({
    config: testConfig(),
    fetchImpl,
    scheduleBackground: (task) => { pending.push(task); },
    nowSeconds: () => Math.floor(nowMs / 1000),
  });
  const flush = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0, pending.length));
  };
  const postQq = async (payload: Record<string, unknown>) => {
    const rawBody = JSON.stringify(payload);
    const ts = String(Math.floor(nowMs / 1000));
    const { privateKey } = deriveEd25519Keys(QQ_SECRET);
    const signature = sign(null, Buffer.from(`${ts}${rawBody}`, "utf8"), privateKey).toString("hex");
    expect(verifyWebhookSignature(QQ_SECRET, ts, signature, rawBody)).toBe(true);
    const res = await gateway.app.request("http://localhost/webhooks/qq/qq-b", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature-timestamp": ts, "x-signature-ed25519": signature },
      body: rawBody,
    });
    await flush();
    return res;
  };
  return { ...gateway, postQq };
}

describe("QQ rich messages: native Markdown, suggestPrompts, is_wakeup, and mention precision", () => {
  it("validateOutboundMessage validates format, suggestPrompts and isWakeup strictly", () => {
    expect(validateOutboundMessage({ type: "text", text: "# hi", format: "markdown" })).toEqual({
      type: "text", text: "# hi", format: "markdown",
    });
    expect(validateOutboundMessage({ type: "text", text: "hi", suggestPrompts: [" 再试一次 ", "详情"], isWakeup: true })).toEqual({
      type: "text", text: "hi", suggestPrompts: ["再试一次", "详情"], isWakeup: true,
    });
    // Invalid values rejected (not silently coerced)
    expect(validateOutboundMessage({ type: "text", text: "hi", format: "html" })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", isWakeup: "yes" })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", suggestPrompts: [] })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", suggestPrompts: ["a", "b", "c", "d"] })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", suggestPrompts: [""] })).toBeNull();
    expect(validateOutboundMessage({ type: "text", text: "hi", suggestPrompts: ["字".repeat(21)] })).toBeNull();
    // Exactly 20 CJK characters accepted
    expect(validateOutboundMessage({ type: "text", text: "hi", suggestPrompts: ["字".repeat(20)] })).not.toBeNull();
  });

  it("sends QQ native Markdown (msg_type=2 without content), C2C suggestPrompts, and never mixes msg_id with is_wakeup", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const h = makeQqHarness(async (url, init) => {
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.endsWith("/messages")) {
        sentBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return Response.json({ id: `msg-${sentBodies.length}` });
      }
      return new Response(null, { status: 204 });
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq-b", platform: "qq", credentials: { appId: "1020001", clientSecret: QQ_SECRET } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq-b", workerId: "w", inboundMode: "default", allowedScenes: ["c2c", "group"] });

      const makePayload = (id: string, scene: "c2c" | "group", conv: string) => ({
        v: 1 as const, sessionId: `qq-b:${scene}:${conv}:${id}`, botId: "qq-b", platform: "qq" as const, workerId: "w",
        scene, conversationId: conv, senderId: "u1", replyToMessageId: id, exp: Date.now() + 60_000, maxMessages: 5,
      });
      const reply = (id: string, scene: "c2c" | "group", conv: string, message: Record<string, unknown>, key: string) =>
        h.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify({ replyToken: h.replySigner.sign(makePayload(id, scene, conv)), message }),
        });

      // 1. C2C passive Markdown + suggestPrompts + (attempted) isWakeup -> must NOT send is_wakeup or content
      const r1 = await reply("m1", "c2c", "u1", {
        type: "text", text: "**报告**", format: "markdown", suggestPrompts: ["继续", "详情"], isWakeup: true,
      }, "k1");
      expect(r1.status).toBe(200);
      expect(sentBodies[0]).toMatchObject({ msg_type: 2, markdown: { content: "**报告**" }, suggest_prompt: [{ text: "继续" }, { text: "详情" }] });
      expect(sentBodies[0]).not.toHaveProperty("content");
      expect(sentBodies[0]).not.toHaveProperty("is_wakeup");
      expect(sentBodies[0]).toMatchObject({ msg_id: "m1", msg_seq: 1 });

      // 2. Group Markdown + suggestPrompts -> suggestPrompt omitted in group
      const r2 = await reply("m2", "group", "g1", {
        type: "text", text: "## 群通知", format: "markdown", suggestPrompts: ["收到"],
      }, "k2");
      expect(r2.status).toBe(200);
      expect(sentBodies[1]).toEqual({ msg_type: 2, markdown: { content: "## 群通知" }, msg_id: "m2", msg_seq: 1 });

      // 3. Plain text unchanged
      const r3 = await reply("m3", "c2c", "u1", { type: "text", text: "plain" }, "k3");
      expect(r3.status).toBe(200);
      expect(sentBodies[2]).toEqual({ msg_type: 0, content: "plain", msg_id: "m3", msg_seq: 1 });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("proactive isWakeup only allowed on QQ C2C, sends is_wakeup=true without msg_id, and media fallback never consumes recall", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
        if (url.endsWith("/files")) {
          return Response.json({ err_code: 850019, message: "不支持的文件格式" }, { status: 400 });
        }
        if (url.endsWith("/messages")) {
          sentBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
          return Response.json({ id: `p-${sentBodies.length}` });
        }
        if (url.startsWith("https://api.telegram.org/")) {
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq-b", platform: "qq", credentials: { appId: "1020001", clientSecret: QQ_SECRET } }),
      });
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg-b", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "p", name: "P" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq-b", workerId: "p", allowProactive: true, proactiveScenes: ["c2c", "group"] });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "p", allowProactive: true, proactiveScenes: ["c2c"] });

      const push = (botId: string, scene: string, message: Record<string, unknown>, key: string) =>
        h.app.request(`http://localhost/v1/bots/${botId}/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify({ scene, targetId: "u1", message }),
        });

      // QQ group isWakeup -> 400
      expect((await push("qq-b", "group", { type: "text", text: "hi", isWakeup: true }, "w-group")).status).toBe(400);
      // TG C2C isWakeup -> 400
      expect((await push("tg-b", "c2c", { type: "text", text: "hi", isWakeup: true }, "w-tg")).status).toBe(400);

      // QQ C2C Markdown wakeup -> msg_type 2, markdown, is_wakeup true, NO msg_id
      const ok = await push("qq-b", "c2c", {
        type: "text", text: "# 好久不见\n**回来看看**", format: "markdown", isWakeup: true, suggestPrompts: ["我回来了"],
      }, "w-ok");
      expect(ok.status).toBe(200);
      expect(sentBodies[0]).toEqual({
        msg_type: 2,
        markdown: { content: "# 好久不见\n**回来看看**" },
        suggest_prompt: [{ text: "我回来了" }],
        is_wakeup: true,
      });

      // Media fallback on upload failure -> fallbackText sent as plain msg_type=0 and does NOT carry is_wakeup
      const media = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "image/png" },
        body: Buffer.from([1, 2, 3]),
      });
      const { mediaId } = await media.json() as { mediaId: string };
      const fb = await push("qq-b", "c2c", {
        type: "media", mediaType: "image", media: { mediaId }, fallbackText: "图片暂不可用", isWakeup: true,
      }, "w-media-fb");
      // Media message with isWakeup on media type: validateOutboundMessage only allows isWakeup on text? Check:
      // media isWakeup is silently dropped by validator (only text carries it), so fallback is plain msg_type=0.
      expect(fb.status).toBe(200);
      expect(sentBodies[1]).toEqual({ msg_type: 0, content: "图片暂不可用" });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("Telegram sends format=markdown text as plain text without parse_mode and ignores suggestPrompts", async () => {
    let tgBody: Record<string, unknown> | null = null;
    const h = createGatewayApp({
      config: testConfig(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://api.telegram.org/")) {
          tgBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          return Response.json({ ok: true, result: { message_id: 5 } });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg-b", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: "secret-12345678" } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "p", name: "P" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "tg-b", workerId: "p", allowProactive: true, proactiveScenes: ["c2c"] });
      const res = await h.app.request("http://localhost/v1/bots/tg-b/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "c2c", targetId: "123", message: { type: "text", text: "**bold**", format: "markdown", suggestPrompts: ["x"] } }),
      });
      expect(res.status).toBe(200);
      expect(tgBody).toMatchObject({ chat_id: "123", text: "**bold**" });
      expect(tgBody).not.toHaveProperty("parse_mode");
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("QQ group strips only leading @mentions confirmed is_you, preserving user's leading @ of another member", async () => {
    const envelopes: CanonicalEventEnvelope[] = [];
    const h = makeQqHarness(async (url, init) => {
      if (url === "https://worker.example.com/hook") {
        envelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
        return Response.json({ action: "ignore" });
      }
      return Response.json({ id: "ok" });
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq-b", platform: "qq", credentials: { appId: "1020001", clientSecret: QQ_SECRET } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://worker.example.com/hook" }),
      });
      h.repo.upsertGrant({ botId: "qq-b", workerId: "w", inboundMode: "default", allowedScenes: ["group"] });

      await h.postQq({
        op: 0, t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "gm1", group_openid: "g1", content: "<@!bot_self> <@member_2> 你好",
          author: { member_openid: "m1" },
          mentions: [
            { id: "bot_self", is_you: true, bot: true },
            { id: "member_2", username: "张三", is_you: false },
          ],
        },
      });
      await h.postQq({
        op: 0, t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "gm2", group_openid: "g1", content: "<@member_2> 请看一下",
          author: { member_openid: "m1" },
          mentions: [
            { id: "bot_self", is_you: true, bot: true },
            { id: "member_2", username: "张三", is_you: false },
          ],
        },
      });

      expect(envelopes).toHaveLength(2);
      expect(envelopes[0]!.event.text).toBe("<@member_2> 你好");
      expect(envelopes[1]!.event.text).toBe("<@member_2> 请看一下");
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("QQ Markdown 202 async review under #21 error taxonomy never sends content or fallback and caches unknown", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const h = makeQqHarness(async (url, init) => {
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.endsWith("/messages")) {
        bodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return Response.json({ err_code: 304024, message: "awaiting audit" }, { status: 202 });
      }
      return new Response(null, { status: 204 });
    });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq-b", platform: "qq", credentials: { appId: "1020001", clientSecret: QQ_SECRET } }),
      });
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W" }),
      });
      const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq-b", workerId: "w", allowProactive: true, proactiveScenes: ["c2c"] });

      const res = await h.app.request("http://localhost/v1/bots/qq-b/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "md-202" },
        body: JSON.stringify({ scene: "c2c", targetId: "u1", message: { type: "text", text: "**hello**", format: "markdown" } }),
      });
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ code: "DELIVERY_UNKNOWN", deliveryState: "unknown" });
      expect(bodies).toEqual([{ msg_type: 2, markdown: { content: "**hello**" } }]);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

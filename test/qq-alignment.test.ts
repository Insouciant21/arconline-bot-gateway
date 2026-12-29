import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { deriveEd25519Keys, verifyWebhookSignature } from "../src/crypto/qq-ed25519.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

function testConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 8787,
    host: "127.0.0.1",
    publicBaseUrl: null, // Force binary file_data upload path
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
const SECRET = "qq-secret-abcdef123456";

function signQqBody(timestamp: string, rawBody: string): string {
  const { privateKey } = deriveEd25519Keys(SECRET);
  return sign(null, Buffer.from(`${timestamp}${rawBody}`, "utf8"), privateKey).toString("hex");
}

function makeHarness(fetchHandler: (url: string, init?: RequestInit) => Promise<Response>, publicBaseUrl: string | null = null) {
  const pending: Promise<void>[] = [];
  let nowMs = 1_750_000_000_000;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    return fetchHandler(input instanceof Request ? input.url : String(input), init);
  }) as typeof fetch;

  const gateway = createGatewayApp({
    config: testConfig({ publicBaseUrl }),
    fetchImpl,
    scheduleBackground: (task) => { pending.push(task); },
    nowSeconds: () => Math.floor(nowMs / 1000),
  });

  const flush = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0, pending.length));
  };

  const postQq = async (payload: Record<string, unknown>, timestampOffsetSec = 0) => {
    const rawBody = JSON.stringify(payload);
    const ts = String(Math.floor(nowMs / 1000) + timestampOffsetSec);
    const signature = signQqBody(ts, rawBody);
    expect(verifyWebhookSignature(SECRET, ts, signature, rawBody)).toBe(true);
    const res = await gateway.app.request("http://localhost/webhooks/qq/qq-b", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature-timestamp": ts, "x-signature-ed25519": signature },
      body: rawBody,
    });
    await flush();
    return res;
  };

  return { ...gateway, postQq, setNowMs: (ms: number) => { nowMs = ms; }, nowMs: () => nowMs };
}

async function setupBotAndWorker(h: ReturnType<typeof makeHarness>) {
  await h.app.request("http://localhost/admin/bots", {
    method: "POST",
    headers: ADMIN_AUTH,
    body: JSON.stringify({ id: "qq-b", platform: "qq", credentials: { appId: "1020001", clientSecret: SECRET } }),
  });
  const wRes = await h.app.request("http://localhost/admin/workers", {
    method: "POST",
    headers: ADMIN_AUTH,
    body: JSON.stringify({
      id: "w",
      name: "W",
      endpointUrl: "https://worker.example.com/hook",
      manifest: { commands: [{ name: "run", aliases: ["/run"] }] },
    }),
  });
  const { credentials } = await wRes.json() as { credentials: { apiToken: string } };
  h.repo.upsertGrant({ botId: "qq-b", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c", "group"] });
  return credentials.apiToken;
}

describe("QQ platform alignment", () => {
  it("advertises C2C maxReplyMessages=4 and Group maxReplyMessages=5, and dedups by message ID", async () => {
    const envelopes: CanonicalEventEnvelope[] = [];
    const qqSent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const h = makeHarness(async (url, init) => {
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://api.bot.qq.com/")) {
        qqSent.push({ url, body: JSON.parse(String(init?.body || "{}")) });
        return Response.json({ id: `out-${qqSent.length}` });
      }
      if (url === "https://worker.example.com/hook") {
        envelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
        return Response.json({ action: "reply", messages: [{ type: "text", text: "ok" }] });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    try {
      const apiToken = await setupBotAndWorker(h);
      expect(apiToken).toBeTruthy();

      const baseMsg = (id: string, scene: "c2c" | "group", text: string, extra: Record<string, unknown> = {}) => ({
        op: 0,
        id: `evt_${id}`,
        t: scene === "c2c" ? "C2C_MESSAGE_CREATE" : "GROUP_AT_MESSAGE_CREATE",
        d: {
          id,
          content: text,
          ...(scene === "c2c"
            ? { author: { user_openid: "user-1" } }
            : { group_openid: "grp-1", author: { member_openid: "member-1" } }),
          ...extra,
        },
      });

      await h.postQq(baseMsg("msg-c2c-1", "c2c", "/run a"));
      await h.postQq(baseMsg("msg-grp-1", "group", " /run <@member_2> 查询"));
      expect(envelopes).toHaveLength(2);
      expect(envelopes[0]!.reply.maxMessages).toBe(4);
      expect(envelopes[1]!.reply.maxMessages).toBe(5);
      expect(envelopes[1]!.deliveryId).toBe("msg-grp-1");

      // Preserves other-user @mentions in text (QQ already stripped the bot @mention)
      expect(envelopes[1]!.event.text).toBe("/run <@member_2> 查询");

      // Redelivery of the same d.id with a DIFFERENT outer payload.id is still deduplicated
      await h.postQq({ ...baseMsg("msg-c2c-1", "c2c", "/run a"), id: "evt_new_outer_id" });
      expect(envelopes).toHaveLength(2);

      // Async replyToken maxMessages = 4 for C2C: 3 async sends succeed, 4th returns 429
      const token = envelopes[0]!.reply.token;
      for (let i = 1; i <= 3; i++) {
        const r = await h.app.request("http://localhost/v1/replies", {
          method: "POST",
          headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": `c2c-${i}` },
          body: JSON.stringify({ replyToken: token, message: { type: "text", text: `part ${i}` } }),
        });
        expect(r.status).toBe(200);
        expect((await r.json() as { seq: number }).seq).toBe(i + 1);
      }
      const fourthAsync = await h.app.request("http://localhost/v1/replies", {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json", "idempotency-key": "c2c-4" },
        body: JSON.stringify({ replyToken: token, message: { type: "text", text: "part 5" } }),
      });
      expect(fourthAsync.status).toBe(429);
      expect(qqSent).toHaveLength(5); // 1 c2c sync + 1 group sync + 3 async replies
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("passes structured mentions and whitelisted refMsgIdx/msgIdx without leaking auth_token", async () => {
    const envelopes: CanonicalEventEnvelope[] = [];
    const h = makeHarness(async (url, init) => {
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://api.bot.qq.com/")) return Response.json({ id: "m1" });
      if (url === "https://worker.example.com/hook") {
        envelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
        return Response.json({ action: "ignore" });
      }
      throw new Error(`Unexpected ${url}`);
    });
    try {
      await setupBotAndWorker(h);
      await h.postQq({
        op: 0,
        id: "outer-1",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "msg-ref-1",
          content: "/run 看看这个 <@member-2>",
          group_openid: "grp-1",
          author: { member_openid: "member-1" },
          message_scene: { ext: ["msg_idx=IDX_SELF==", "ref_msg_idx=IDX_REF==", "auth_token=SECRET_MUST_NOT_LEAK"] },
          mentions: [
            { member_openid: "member-bot", id: "member-bot", is_you: true },
            { member_openid: "member-2", id: "member-2", username: "张三", bot: false },
          ],
          attachments: [
            { url: "https://cdn.qq.com/a.jpg", content_type: "image/jpeg", filename: "a.jpg", size: 1234, width: 100, height: 50 },
          ],
        },
      });
      expect(envelopes).toHaveLength(1);
      const ev = envelopes[0]!.event;
      expect(ev.mentions).toEqual([{ id: "member-2", name: "张三", isBot: false }]);
      expect(ev.replyTo).toEqual({ refMsgIdx: "IDX_REF==", msgIdx: "IDX_SELF==" });
      expect(JSON.stringify(envelopes[0])).not.toContain("SECRET_MUST_NOT_LEAK");
      expect(ev.attachments[0]).toMatchObject({ type: "image", size: 1234, width: 100, height: 50 });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("supplies default file_name on binary file_data upload, and never sends fallbackText after send failure", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let failSend = false;
    const h = makeHarness(async (url, init) => {
      if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
      if (url.startsWith("https://api.bot.qq.com/")) {
        const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        requests.push({ url, body });
        if (url.endsWith("/files")) return Response.json({ file_info: "FI_TOKEN" });
        if (failSend) throw new Error("socket timeout after request sent");
        return Response.json({ id: "msg-ok" });
      }
      throw new Error(`Unexpected ${url}`);
    });
    try {
      await setupBotAndWorker(h);
      // Create a pure push worker token
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "pusher", name: "Pusher" }),
      });
      const pushToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "qq-b", workerId: "pusher", allowProactive: true, proactiveScenes: ["c2c"] });

      const mediaUpload = await h.app.request("http://localhost/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${pushToken}`, "content-type": "image/png" },
        body: Buffer.from([137, 80, 78, 71]),
      });
      const { mediaId } = await mediaUpload.json() as { mediaId: string };

      // 1. Successful push without fileName -> file_data upload includes default file_name
      const okRes = await h.app.request("http://localhost/v1/bots/qq-b/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${pushToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "user-1",
          message: { type: "media", mediaType: "image", media: { mediaId }, text: "caption", fallbackText: "fallback" },
        }),
      });
      expect(okRes.status).toBe(200);
      expect(requests[0]!.body.file_data).toBeTruthy();
      expect(requests[0]!.body.file_name).toBe("image.png");
      expect(requests[1]!.body.msg_type).toBe(7);

      // 2. Send timeout after upload succeeded -> must NOT send fallbackText
      requests.length = 0;
      failSend = true;
      const failRes = await h.app.request("http://localhost/v1/bots/qq-b/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${pushToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "c2c",
          targetId: "user-1",
          message: { type: "media", mediaType: "image", media: { mediaId }, fallbackText: "fallback-text" },
        }),
      });
      expect(failRes.status).toBe(502);
      // Exactly 1 upload + 1 send attempt; NO second send of fallbackText
      expect(requests).toHaveLength(2);
      expect(requests[1]!.url).toContain("/messages");
      expect(requests[1]!.body.msg_type).toBe(7);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

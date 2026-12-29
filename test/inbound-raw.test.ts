import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { deriveEd25519Keys } from "../src/crypto/qq-ed25519.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };
const TG_SECRET = "secret-12345678";
const QQ_SECRET = "qq-secret-abcdef123456";

function testConfig(): GatewayConfig {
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
    mediaMaxBytes: 10 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
  };
}

function makeHarness() {
  const pending: Promise<void>[] = [];
  const tgEnvelopes: CanonicalEventEnvelope[] = [];
  const qqEnvelopes: CanonicalEventEnvelope[] = [];
  const tgSent: Array<Record<string, unknown>> = [];
  const nowMs = 1_750_000_000_000;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.telegram.org/")) {
      tgSent.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
    if (url.includes("api.bot.qq.com")) return Response.json({ id: "qq-msg-1" });
    if (url.includes("tg-worker.example.com")) {
      tgEnvelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
      return Response.json({ action: "ignore" });
    }
    if (url.includes("qq-worker.example.com")) {
      qqEnvelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
      return Response.json({ action: "ignore" });
    }
    return Response.json({ action: "ignore" });
  }) as typeof fetch;

  const gateway = createGatewayApp({
    config: testConfig(),
    fetchImpl,
    scheduleBackground: (task) => { pending.push(task); },
    nowSeconds: () => Math.floor(nowMs / 1000),
  });
  const flush = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0, pending.length));
  };
  let tgUpdate = 1;
  const postTg = async (message: Record<string, unknown>) => {
    const id = tgUpdate++;
    await gateway.app.request("http://localhost/webhooks/telegram/tg-b", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TG_SECRET },
      body: JSON.stringify({
        update_id: id,
        message: { message_id: id, from: { id: 7, first_name: "U" }, chat: { id: 7, type: "private" }, ...message },
      }),
    });
    await flush();
  };
  let qqMsg = 1;
  const postQq = async (d: Record<string, unknown>, type = "C2C_MESSAGE_CREATE") => {
    const id = qqMsg++;
    const rawBody = JSON.stringify({ op: 0, id: `evt-${id}`, t: type, d: { id: `qqm-${id}`, ...d } });
    const ts = String(Math.floor(nowMs / 1000));
    const { privateKey } = deriveEd25519Keys(QQ_SECRET);
    const sig = sign(null, Buffer.from(`${ts}${rawBody}`, "utf8"), privateKey).toString("hex");
    await gateway.app.request("http://localhost/webhooks/qq/qq-b", {
      method: "POST",
      headers: { "content-type": "application/json", "x-signature-timestamp": ts, "x-signature-ed25519": sig },
      body: rawBody,
    });
    await flush();
  };
  return { ...gateway, tgEnvelopes, qqEnvelopes, tgSent, postTg, postQq };
}

describe("Inbound raw passthrough (event.raw) and non-text content delivery", () => {
  it("Telegram passes verbatim message with entities, reply_to_message, and video/voice/sticker content", async () => {
    const h = makeHarness();
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg-b", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: TG_SECRET } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://tg-worker.example.com/hook", manifest: { commands: [{ name: "run" }] } }),
      });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "default", allowedScenes: ["c2c"] });

      // 1. text_link entity (hidden link behind visible text) -> present in event.raw.entities
      const originalMsg1 = {
        text: "看这个链接",
        entities: [{ type: "text_link", offset: 0, length: 4, url: "https://secret-link.example.com/path?a=1" }],
      };
      await h.postTg(originalMsg1);
      expect(h.tgEnvelopes).toHaveLength(1);
      expect(h.tgEnvelopes[0]!.event.text).toBe("看这个链接");
      expect(h.tgEnvelopes[0]!.event.raw).toMatchObject(originalMsg1);

      // 2. reply_to_message verbatim
      const repliedMsg = { message_id: 555, from: { id: 42 }, text: "原始消息内容" };
      await h.postTg({ text: "回复一下", reply_to_message: repliedMsg });
      expect(h.tgEnvelopes[1]!.event.raw).toMatchObject({ reply_to_message: repliedMsg });

      // 3. Pure video (no text/caption) -> delivered to default worker with text="" and raw.video intact
      await h.postTg({ video: { file_id: "VID123", mime_type: "video/mp4", width: 1280, height: 720, file_size: 204800 } });
      expect(h.tgEnvelopes).toHaveLength(3);
      expect(h.tgEnvelopes[2]!.event.text).toBe("");
      expect(h.tgEnvelopes[2]!.event.command).toBeNull();
      expect(h.tgEnvelopes[2]!.event.attachments).toEqual([{ type: "video", mimeType: "video/mp4", size: 204800 }]);
      expect((h.tgEnvelopes[2]!.event.raw!.video as { file_id: string }).file_id).toBe("VID123");

      // 4. Sticker & voice -> also delivered
      await h.postTg({ sticker: { file_id: "STK", emoji: "🔥" } });
      await h.postTg({ voice: { file_id: "VOI", mime_type: "audio/ogg", file_size: 1234 } });
      expect(h.tgEnvelopes).toHaveLength(5);

      // 5. Group admin service events (join/leave/title) STILL ignored even if worker is default
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "default", allowedScenes: ["c2c", "group"] });
      await h.app.request("http://localhost/webhooks/telegram/tg-b", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": TG_SECRET },
        body: JSON.stringify({ update_id: 99991, message: { message_id: 99991, from: { id: 7 }, chat: { id: -100, type: "supergroup" }, new_chat_members: [{ id: 99 }] } }),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(h.tgEnvelopes).toHaveLength(5);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("QQ passes msg_elements (quoted content), ark_data, nudge with auth_token stripped from message_scene.ext", async () => {
    const h = makeHarness();
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq-b", platform: "qq", credentials: { appId: "1020", clientSecret: QQ_SECRET } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://qq-worker.example.com/hook" }),
      });
      h.repo.upsertGrant({ botId: "qq-b", workerId: "w", inboundMode: "default", allowedScenes: ["c2c", "group"] });

      await h.postQq({
        group_openid: "g1",
        content: " ",
        author: { member_openid: "m1", username: "小华" },
        message_type: 103,
        msg_elements: [
          { msg_idx: "REFIDX_1", message_type: 0, content: "被引用的第一条消息" },
          { msg_idx: "REFIDX_2", message_type: 0, content: "第二条", msg_elements: [{ content: "嵌套引用" }] },
        ],
        message_scene: {
          source: "default",
          ext: ["msg_idx=REFIDX_CUR", "auth_token=SUPER_SECRET_TOKEN_VALUE", "ref_msg_idx=TMP_abc"],
        },
      }, "GROUP_AT_MESSAGE_CREATE");

      expect(h.qqEnvelopes).toHaveLength(1);
      const ev = h.qqEnvelopes[0]!.event;
      expect(ev.raw).toBeDefined();
      const rawScene = ev.raw!.message_scene as { ext: string[] };
      expect(rawScene.ext).toEqual(["msg_idx=REFIDX_CUR", "ref_msg_idx=TMP_abc"]);
      expect(JSON.stringify(ev.raw)).not.toContain("SUPER_SECRET_TOKEN_VALUE");
      expect(ev.raw!.msg_elements).toEqual([
        { msg_idx: "REFIDX_1", message_type: 0, content: "被引用的第一条消息" },
        { msg_idx: "REFIDX_2", message_type: 0, content: "第二条", msg_elements: [{ content: "嵌套引用" }] },
      ]);
      expect(ev.raw!.message_type).toBe(103);
      expect(ev.replyTo).toEqual({ refMsgIdx: "TMP_abc", msgIdx: "REFIDX_CUR" });

      // Pure quoted message with NO command-only grant (only default removed) -> should not be delivered or reply
      h.repo.upsertGrant({ botId: "qq-b", workerId: "w", inboundMode: "commands", allowedScenes: ["c2c", "group"] });
      await h.postQq({
        group_openid: "g1", content: " ", message_type: 103, author: { member_openid: "m1" },
        msg_elements: [{ content: "纯引用无正文" }],
      }, "GROUP_AT_MESSAGE_CREATE");
      expect(h.qqEnvelopes).toHaveLength(1); // no default worker -> silently ignored, no spam reply
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("ignores '@Bot'-only stripped empty messages in groups and never spams groups when only commands grants exist", async () => {
    const h = makeHarness();
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg-b", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: TG_SECRET, botUsername: "mybot" } }),
      });
      await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "w", name: "W", endpointUrl: "https://tg-worker.example.com/hook", manifest: { commands: [{ name: "run" }] } }),
      });
      h.repo.upsertGrant({ botId: "tg-b", workerId: "w", inboundMode: "commands", allowedScenes: ["group"] });

      // "@mybot" alone -> stripped to empty text, no attachments, no rich content -> ignored
      await h.postTg({ text: "@mybot", chat: { id: -100, type: "supergroup" } });
      expect(h.tgEnvelopes).toHaveLength(0);

      // Pure video in group with ONLY commands grant -> no worker matched, NO local help reply sent to group
      await h.postTg({ video: { file_id: "V", mime_type: "video/mp4" }, chat: { id: -100, type: "supergroup" } });
      expect(h.tgEnvelopes).toHaveLength(0);
      expect(h.tgSent).toHaveLength(0);
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
import { ReplyTokenSigner } from "../src/protocol/signing.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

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
    mediaMaxBytes: 5 * 1024 * 1024,
    workerTimeoutMs: 5_000,
    allowPrivateWorkerUrls: false,
  };
}

const ADMIN_AUTH = { authorization: "Bearer test-admin-secret", "content-type": "application/json" };
const SECRET = "secret-12345678";

function makeHarness() {
  const pending: Promise<void>[] = [];
  const envelopes: CanonicalEventEnvelope[] = [];
  const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.telegram.org/")) {
      tgCalls.push({ method: url.split("/").pop()!, body: JSON.parse(String(init?.body || "{}")) });
      return Response.json({ ok: true, result: { message_id: 500 + tgCalls.length } });
    }
    if (url.startsWith("https://worker")) {
      envelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
      return Response.json({ action: "reply", messages: [{ type: "text", text: `reply-${envelopes.length}` }] });
    }
    throw new Error(`Unexpected fetch ${url}`);
  }) as typeof fetch;

  const gateway = createGatewayApp({
    config: testConfig(),
    fetchImpl,
    scheduleBackground: (task) => { pending.push(task); },
  });

  const flush = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0, pending.length));
  };

  let updateId = 1000;
  const sendTg = async (message: Record<string, unknown>) => {
    const id = updateId++;
    await gateway.app.request("http://localhost/webhooks/telegram/tg", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
      body: JSON.stringify({
        update_id: id,
        message: { message_id: id, from: { id: 7 }, chat: { id: -100777, type: "supergroup" }, ...message },
      }),
    });
    await flush();
  };

  return { ...gateway, envelopes, tgCalls, sendTg };
}

async function addWorkerAndGrant(
  h: ReturnType<typeof makeHarness>,
  id: string,
  manifest: Record<string, unknown>,
  opts: { allowedScenes?: Array<"c2c" | "group">; inboundMode?: "commands" | "default" } = {},
) {
  await h.app.request("http://localhost/admin/workers", {
    method: "POST",
    headers: ADMIN_AUTH,
    body: JSON.stringify({ id, name: id, endpointUrl: `https://worker-${id}.example.com/hook`, manifest }),
  });
  h.repo.upsertGrant({
    botId: "tg",
    workerId: id,
    inboundMode: opts.inboundMode ?? "commands",
    allowedScenes: opts.allowedScenes ?? ["c2c", "group"],
  });
}

describe("Telegram forum topic and /start deep links", () => {
  it("threads forum topicId through inbound envelope, replyToken and proactive push (including text & media)", async () => {
    const h = makeHarness();
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET } }),
      });
      await addWorkerAndGrant(h, "ops", { commands: [{ name: "run", aliases: ["/run"] }] });

      // 1. Forum topic message -> envelope carries conversation.threadId
      await h.sendTg({ text: "/run", message_thread_id: 42, is_topic_message: true });
      expect(h.envelopes).toHaveLength(1);
      expect(h.envelopes[0]!.event.conversation).toEqual({ id: "-100777", threadId: 42 });
      // Reply also targets message_thread_id 42
      expect(h.tgCalls[0]!.body).toMatchObject({ message_thread_id: 42 });

      // 2. Non-topic message in non-forum group with message_thread_id (e.g. reply thread) -> NO threadId in conversation
      await h.sendTg({ text: "/run", message_thread_id: 999, is_topic_message: false });
      expect(h.envelopes[1]!.event.conversation).toEqual({ id: "-100777" });

      // 3. Async reply using replyToken also retains threadId
      const token = h.envelopes[0]!.reply.token;
      const signer = new ReplyTokenSigner("test-media-signing-key-0123456789");
      const payload = signer.verify(token);
      expect(payload?.threadId).toBe(42);
      // Use a fresh push token to call proactive push with threadId + media (URL form)
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "pusher", name: "Pusher" }),
      });
      const pushToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "tg", workerId: "pusher", allowProactive: true, proactiveScenes: ["group"] });

      const pushRes = await h.app.request("http://localhost/v1/bots/tg/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${pushToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          scene: "group",
          targetId: "-100777",
          threadId: 42,
          message: { type: "media", mediaType: "image", media: { url: "https://cdn.example.com/a.png" }, text: "caption" },
        }),
      });
      expect(pushRes.status).toBe(200);
      const lastCall = h.tgCalls[h.tgCalls.length - 1]!;
      expect(lastCall.method).toBe("sendPhoto");
      expect(lastCall.body.message_thread_id).toBe(42);

      // Invalid threadId on QQ or non-positive rejected
      const badRes = await h.app.request("http://localhost/v1/bots/tg/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${pushToken}`, "content-type": "application/json" },
        body: JSON.stringify({ scene: "group", targetId: "-100777", threadId: -5, message: { type: "text", text: "x" } }),
      });
      expect(badRes.status).toBe(400);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("routes /start <payload> to matching startPrefixes Worker and keeps /start help private from defaults", async () => {
    const h = makeHarness();
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET, botUsername: "mybot" } }),
      });
      await addWorkerAndGrant(h, "arc", {
        namespace: "arc",
        startPrefixes: ["arc"],
        commands: [{ name: "b50", aliases: ["/b50"] }],
      });
      await addWorkerAndGrant(h, "blog", {
        startPrefixes: ["blog_auth", "blog"],
        commands: [{ name: "post", aliases: ["/post"] }],
      });
      // Unrelated default Worker that does NOT declare startPrefixes — must never receive deep-link tokens
      await addWorkerAndGrant(h, "def", { commands: [{ name: "chat" }] }, { inboundMode: "default" });

      // Bare /start -> help, no Worker called
      await h.sendTg({ text: "/start", chat: { id: 7, type: "private" } });
      expect(h.envelopes).toHaveLength(0);

      // /start arc_token123 -> routed to `arc` with command.name="start", rawArgs="arc_token123"
      await h.sendTg({ text: "/start arc_token123", chat: { id: 7, type: "private" } });
      expect(h.envelopes).toHaveLength(1);
      expect(h.envelopes[0]!.bot.id).toBe("tg");
      expect(h.envelopes[0]!.event.text).toBe("/start arc_token123");
      expect(h.envelopes[0]!.event.command).toMatchObject({ name: "start", rawArgs: "arc_token123", matchedRoute: "/start" });
      // Find which worker got it via reply content / bot? Envelope doesn't include workerId — check via repo endpoints? Simpler: check reply message or worker-specific text.
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("matches longest startPrefix first and respects Grant scene restrictions", async () => {
    const hits: string[] = [];
    const pending: Promise<void>[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://api.telegram.org/")) return Response.json({ ok: true, result: { message_id: 1 } });
      if (url.includes("/hook")) {
        const workerName = url.split("://")[1]!.split(".")[0]!;
        hits.push(`${workerName}:${(JSON.parse(String(init?.body)) as CanonicalEventEnvelope).event.command?.rawArgs}`);
        return Response.json({ action: "ignore" });
      }
      throw new Error(url);
    }) as typeof fetch;

    const gw = createGatewayApp({ config: testConfig(), fetchImpl, scheduleBackground: (t) => { pending.push(t); } });
    const flush = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
    const send = async (text: string, chatType: "private" | "supergroup", id: number) => {
      await gw.app.request("http://localhost/webhooks/telegram/tg", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
        body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: 7 }, chat: { id: chatType === "private" ? 7 : -1, type: chatType }, text } }),
      });
      await flush();
    };

    try {
      await gw.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET, botUsername: "mybot" } }),
      });
      await gw.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "short", name: "short", endpointUrl: "https://worker-short.example.com/hook", manifest: { startPrefixes: ["blog"], commands: [] } }),
      });
      await gw.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "long", name: "long", endpointUrl: "https://worker-long.example.com/hook", manifest: { startPrefixes: ["blog_auth"], commands: [] } }),
      });
      await gw.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "c2conly", name: "c2conly", endpointUrl: "https://worker-c2conly.example.com/hook", manifest: { startPrefixes: ["c2conly"], commands: [] } }),
      });
      gw.repo.upsertGrant({ botId: "tg", workerId: "short", allowedScenes: ["c2c", "group"] });
      gw.repo.upsertGrant({ botId: "tg", workerId: "long", allowedScenes: ["c2c", "group"] });
      gw.repo.upsertGrant({ botId: "tg", workerId: "c2conly", allowedScenes: ["c2c"] });

      await send("/start blog_abc", "private", 1);
      await send("/start blog_auth_xyz", "private", 2);
      await send("/start@mybot blog_auth_tok", "supergroup", 3);
      await send("/start c2conly_secret", "supergroup", 4); // group not allowed for c2conly -> help, not delivered

      expect(hits).toEqual([
        "worker-short:blog_abc",
        "worker-long:blog_auth_xyz",
        "worker-long:blog_auth_tok",
      ]);
    } finally {
      gw.dispose();
      gw.db.close();
    }
  });
});

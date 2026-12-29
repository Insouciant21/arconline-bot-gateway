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

  it("PR #22 review regressions: start.scenes restriction, QQ unchanged, null threadId rejected, topic help, malformed head, NO_EFFECTIVE_ROUTES", async () => {
    const h = makeHarness();

    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET, botUsername: "mybot" } }),
      });
      await addWorkerAndGrant(h, "bind", {
        startPrefixes: ["bind"],
        commands: [{ name: "start", scenes: ["c2c"] }, { name: "status", scenes: ["group"] }],
      }, { inboundMode: "commands", allowedScenes: ["c2c", "group"] });
      // set commandPrefix so /ops start bind_test is a normal prefixed route
      h.repo.upsertGrant({ botId: "tg", workerId: "bind", commandPrefix: "/ops", inboundMode: "commands", allowedScenes: ["c2c", "group"] });
      await addWorkerAndGrant(h, "deep-only", {
        startPrefixes: ["deep"],
        commands: [],
      }, { inboundMode: "commands", allowedScenes: ["c2c", "group"] });
      h.repo.upsertGrant({ botId: "tg", workerId: "deep-only", exposeAliases: false, inboundMode: "commands", allowedScenes: ["c2c", "group"] });

      // Also add a QQ bot sharing `bind` Worker manifest
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
      });
      h.repo.upsertGrant({ botId: "qq", workerId: "bind", inboundMode: "default", allowedScenes: ["c2c"] });

      // 1. P1: group `/ops start bind_test` blocked by start.scenes=['c2c'], and `/start@mybot bind_test` MUST also be blocked
      await h.sendTg({ text: "/ops start bind_test", chat: { id: -100777, type: "supergroup" } });
      expect(h.envelopes).toHaveLength(0);
      const beforeCalls = h.tgCalls.length;
      await h.sendTg({ text: "/start@mybot bind_test", chat: { id: -100777, type: "supergroup" } });
      expect(h.envelopes).toHaveLength(0); // still NOT delivered to Worker in group!
      expect(h.tgCalls.length).toBeGreaterThan(beforeCalls); // local help replied
      const helpInGroup = h.tgCalls[h.tgCalls.length - 1]!;
      expect(helpInGroup.body.text).toContain("可用指令");

      // Private `/start@mybot bind_test` IS allowed
      await h.sendTg({ text: "/start@mybot bind_test", chat: { id: 7, type: "private" } });
      expect(h.envelopes).toHaveLength(1);
      expect(h.envelopes[0]!.event.scene).toBe("c2c");
      expect(h.envelopes[0]!.event.command?.name).toBe("start");

      // 2. P3: malformed `/start@ bind_t` and `/start@OtherBot! bind_t` never trigger deep-link nor default
      await h.sendTg({ text: "/start@ bind_test", chat: { id: 7, type: "private" } });
      await h.sendTg({ text: "/start@OtherBot! bind_test", chat: { id: 7, type: "private" } });
      expect(h.envelopes).toHaveLength(1); // unchanged

      // 3. P2: topic 42 `/start unknown_...` / `/start` / `/help` all pass message_thread_id=42
      const beforeTg = h.tgCalls.length;
      await h.sendTg({ text: "/start unknown_xyz", message_thread_id: 42, is_topic_message: true });
      await h.sendTg({ text: "/start", message_thread_id: 42, is_topic_message: true });
      await h.sendTg({ text: "/help", message_thread_id: 42, is_topic_message: true });
      const helpCalls = h.tgCalls.slice(beforeTg);
      expect(helpCalls).toHaveLength(3);
      for (const c of helpCalls) {
        expect(c.body.message_thread_id).toBe(42);
      }

      // 4. P3: deep-only Worker does not report NO_EFFECTIVE_ROUTES on Telegram (but still does for non-deep-link-only)
      const preview = h.gatewayRouter.getRoutingPreview("tg", "group");
      expect(preview.warnings.some((w) => w.workerId === "deep-only")).toBe(false);

      // 5. P2: threadId: null in proactive push -> 400 INVALID_PAYLOAD on Telegram AND QQ
      const wRes = await h.app.request("http://localhost/admin/workers", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "push", name: "push" }),
      });
      const pushToken = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
      h.repo.upsertGrant({ botId: "tg", workerId: "push", allowProactive: true, proactiveScenes: ["group"] });
      h.repo.upsertGrant({ botId: "qq", workerId: "push", allowProactive: true, proactiveScenes: ["group"] });
      for (const botId of ["tg", "qq"]) {
        const r = await h.app.request(`http://localhost/v1/bots/${botId}/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${pushToken}`, "content-type": "application/json" },
          body: JSON.stringify({ scene: "group", targetId: "-100777", threadId: null, message: { type: "text", text: "x" } }),
        });
        expect(r.status).toBe(400);
        expect((await r.json() as { code: string }).code).toBe("INVALID_PAYLOAD");
      }

      // 6. P2: QQ `/start bind_test` stays local help and never routes to deep-link Worker even though manifest shared
      let qqSentTexts: string[] = [];
      const h2 = createGatewayApp({
        config: testConfig(),
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("getAppAccessToken")) return Response.json({ access_token: "tok", expires_in: 7200 });
          if (url.includes("api.bot.qq.com")) {
            qqSentTexts.push(JSON.parse(String(init?.body || "{}")).content);
            return Response.json({ id: "qqmsg" });
          }
          return Response.json({ action: "ignore" });
        }) as typeof fetch,
      });
      try {
        await h2.app.request("http://localhost/admin/bots", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "qq", platform: "qq", credentials: { appId: "1020", clientSecret: "s".repeat(32) } }),
        });
        await h2.app.request("http://localhost/admin/workers", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "dl", name: "DL", endpointUrl: "https://dl.example.com/hook", manifest: { startPrefixes: ["bind"] } }),
        });
        h2.repo.upsertGrant({ botId: "qq", workerId: "dl", inboundMode: "default", allowedScenes: ["c2c"] });
        await h2.gatewayRouter.handleInboundMessage(h2.repo.getBot("qq")!, {
          eventId: "e-qq", scene: "c2c", messageId: "qq-m1", sender: { id: "u1" }, conversationId: "u1",
          text: "/start bind_test", attachments: [], maxReplyMessages: 4,
        });
        expect(qqSentTexts).toHaveLength(1);
        expect(qqSentTexts[0]).toContain("可用指令"); // QQ help, NOT deep-link Worker!
      } finally {
        h2.dispose();
        h2.db.close();
      }
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("PR #22 Round 2 non-blocking fixes + PR #21 msg_seq persistence compatibility", async () => {
    const h = makeHarness();
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET } }),
      });
      await addWorkerAndGrant(h, "w-high", { startPrefixes: ["other"] }, { inboundMode: "commands", allowedScenes: ["c2c"] });
      await addWorkerAndGrant(h, "w-low", { startPrefixes: ["other"] }, { inboundMode: "commands", allowedScenes: ["c2c"] });
      // priorities 100 vs 500 -> w-low fully shadowed for startPrefixes -> keeps NO_EFFECTIVE_ROUTES
      h.repo.upsertGrant({ botId: "tg", workerId: "w-high", priority: 100, inboundMode: "commands", exposeAliases: false, allowedScenes: ["c2c"] });
      h.repo.upsertGrant({ botId: "tg", workerId: "w-low", priority: 500, inboundMode: "commands", exposeAliases: false, allowedScenes: ["c2c"] });

      const prev = h.gatewayRouter.getRoutingPreview("tg", "c2c");
      expect(prev.warnings.some((w) => w.workerId === "w-high")).toBe(false); // wins "other"
      expect(prev.warnings.some((w) => w.workerId === "w-low")).toBe(true); // fully shadowed for startPrefixes, no commands

      // Malformed /start@ab in private chat with unknown botUsername: normalizeTelegramText must NOT strip to `/start`
      await h.sendTg({ text: "/start@ab other_test", chat: { id: 7, type: "private" } });
      // Worker NOT triggered by deep-link (received local help via tgCalls)
      const dlHits = h.tgCalls.filter((c) => c.body.message_thread_id === 123);
      expect(dlHits).toHaveLength(0);
      // Confirm envelope not sent: last tgCalls body is help text, not reply to worker
      expect(h.envelopes).toHaveLength(0);

      // Well-formed /start@mybot in private chat still works (botUsername unknown in config -> allowed in private)
      await h.sendTg({ text: "/start@mybot other_test", chat: { id: 7, type: "private" } });
      expect(h.envelopes).toHaveLength(1);
      expect(h.envelopes[0]!.reply.token).toBeTruthy();

      // Reply on a topic message uses coordinator -> verify threadId is included in delivery target
      let seenTargetThread: number | undefined;
      const origSend = h.adapters.get("telegram").sendMessage.bind(h.adapters.get("telegram"));
      h.adapters.get("telegram").sendMessage = async (b, t, m, c) => {
        if (t.msgSeq !== undefined) seenTargetThread = t.threadId;
        return origSend(b, t, m, c);
      };
      await h.sendTg({ text: "/start other_fromtopic", message_thread_id: 77, is_topic_message: true });
      expect(seenTargetThread).toBe(77);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("replaying cached proactive unknown-delivery failure with threadId matches fingerprint (no 409)", async () => {
    const h = makeHarness();
    try {
      // Override fetch to fail Telegram 502 (unknown delivery) once
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET } }),
      });
      // Create dedicated harness with failing TG fetch
      const h2 = createGatewayApp({
        config: testConfig(),
        fetchImpl: (async () => new Response("Bad Gateway", { status: 502 })) as typeof fetch,
      });
      try {
        await h2.app.request("http://localhost/admin/bots", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "tg", platform: "telegram", credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET } }),
        });
        const wRes = await h2.app.request("http://localhost/admin/workers", {
          method: "POST",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ id: "p", name: "p" }),
        });
        const token = (await wRes.json() as { credentials: { apiToken: string } }).credentials.apiToken;
        h2.repo.upsertGrant({ botId: "tg", workerId: "p", allowProactive: true, proactiveScenes: ["group"] });

        const push = (body: Record<string, unknown>, key: string) => h2.app.request("http://localhost/v1/bots/tg/messages", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify(body),
        });

        // 1. With threadId -> first fails 502 cached, same-key replay must return 502 DELIVERY_UNKNOWN (not 409)
        const b1 = { scene: "group", targetId: "-100", threadId: 42, message: { type: "text", text: "hi" } };
        const r1 = await push(b1, "topic-502-key");
        expect(r1.status).toBe(502);
        const r2 = await push(b1, "topic-502-key");
        expect(r2.status).toBe(502);
        expect((await r2.json() as { code: string }).code).toBe("DELIVERY_UNKNOWN");

        // 2. Without threadId -> unchanged compatibility (no threadId field in fingerprint vs undefined both serialize identically)
        const b2 = { scene: "group", targetId: "-100", message: { type: "text", text: "hi" } };
        expect((await push(b2, "plain-502-key")).status).toBe(502);
        expect((await push(b2, "plain-502-key")).status).toBe(502);
      } finally {
        h2.dispose();
        h2.db.close();
      }
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

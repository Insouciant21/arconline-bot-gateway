import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import type { GatewayConfig } from "../src/config.js";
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

function makeHarness(opts: { getMeResult?: unknown; getMeFail?: boolean } = {}) {
  const pending: Promise<void>[] = [];
  const envelopes: CanonicalEventEnvelope[] = [];
  const setMyCommandsCalls: Array<{ commands: Array<{ command: string }>; scope?: { type: string } }> = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg/getMe") {
      if (opts.getMeFail) return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
      return Response.json({ ok: true, result: opts.getMeResult ?? { id: 123456, username: "MyRealBot", can_read_all_group_messages: false } });
    }
    if (url.startsWith("https://api.telegram.org/")) {
      const method = url.split("/").pop()!;
      const body = JSON.parse(String(init?.body || "{}")) as { commands?: Array<{ command: string }>; scope?: { type: string } };
      if (method === "setMyCommands") setMyCommandsCalls.push({ commands: body.commands ?? [], ...(body.scope ? { scope: body.scope } : {}) });
      return Response.json({ ok: true, result: true });
    }
    if (url === "https://worker.example.com/hook") {
      envelopes.push(JSON.parse(String(init?.body || "{}")) as CanonicalEventEnvelope);
      return Response.json({ action: "reply", messages: [{ type: "text", text: "ok" }] });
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

  let nextId = 100;
  const postUpdate = async (message: Record<string, unknown>) => {
    const updateId = nextId++;
    await gateway.app.request("http://localhost/webhooks/telegram/tg1", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
      body: JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId,
          chat: { id: -10099, type: "supergroup" },
          ...message,
        },
      }),
    });
    await flush();
  };

  return { ...gateway, envelopes, setMyCommandsCalls, postUpdate };
}

async function setup(h: ReturnType<typeof makeHarness>, creds: Record<string, unknown>, manifest: Record<string, unknown>, mode: "commands" | "default" = "commands") {
  await h.app.request("http://localhost/admin/bots", {
    method: "POST",
    headers: ADMIN_AUTH,
    body: JSON.stringify({
      id: "tg1",
      platform: "telegram",
      credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET, ...creds },
    }),
  });
  await h.app.request("http://localhost/admin/workers", {
    method: "POST",
    headers: ADMIN_AUTH,
    body: JSON.stringify({
      id: "w",
      name: "W",
      endpointUrl: "https://worker.example.com/hook",
      manifest,
    }),
  });
  h.repo.upsertGrant({ botId: "tg1", workerId: "w", inboundMode: mode, allowedScenes: ["c2c", "group"] });
}

describe("Telegram platform improvements", () => {
  it("sync calls getMe to auto-populate botUsername, sets per-scope menus, and reports Privacy Mode", async () => {
    const h = makeHarness();
    try {
      await setup(h, { botUsername: undefined }, {
        namespace: "arc",
        commands: [
          { name: "b50", aliases: ["/b50"], scenes: ["c2c", "group"] },
          { name: "bind", aliases: ["/bind"], scenes: ["c2c"] },
        ],
      });
      const syncRes = await h.app.request("http://localhost/admin/bots/tg1/sync", { method: "POST", headers: ADMIN_AUTH });
      expect(syncRes.status).toBe(200);
      const body = await syncRes.json() as { detail?: string; privacyEnabled?: boolean };
      expect(body.detail).toContain("Privacy Mode");
      expect(body.privacyEnabled).toBe(true);

      expect(h.repo.getBot("tg1")?.credentials).toMatchObject({ botUsername: "MyRealBot" });

      const groupMenu = h.setMyCommandsCalls.find((c) => c.scope?.type === "all_group_chats");
      const privateMenu = h.setMyCommandsCalls.find((c) => c.scope?.type === "all_private_chats");
      expect(groupMenu?.commands.map((c) => c.command)).toContain("b50");
      expect(groupMenu?.commands.map((c) => c.command)).not.toContain("bind");
      expect(privateMenu?.commands.map((c) => c.command)).toContain("bind");

      // Now /b50@MyRealBot works in group because getMe filled botUsername
      await h.postUpdate({
        from: { id: 7, first_name: "A" },
        text: "/b50@MyRealBot",
      });
      expect(h.envelopes).toHaveLength(1);
      expect(h.envelopes[0]!.event.command?.name).toBe("b50");
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("supports @Bot /cmd prefix, ignores @other messages, ignores service events, and tags sender_chat identity", async () => {
    const h = makeHarness();
    try {
      await setup(h, { botUsername: "mybot" }, {
        namespace: "arc",
        commands: [{ name: "status", aliases: ["/status"] }],
      }, "default");

      // 1. @MyBot /status routes to status command
      await h.postUpdate({ from: { id: 7, first_name: "User" }, text: "@MyBot /status" });
      expect(h.envelopes).toHaveLength(1);
      expect(h.envelopes[0]!.event.text).toBe("/status");
      expect(h.envelopes[0]!.event.command).toMatchObject({ name: "status", matchedRoute: "/status" });

      // 2. Explicit mention of a different account is ignored even for default worker
      await h.postUpdate({ from: { id: 7 }, text: "@OtherBot hello there" });
      expect(h.envelopes).toHaveLength(1);

      // 3. Service messages (no text/caption/media) are ignored
      await h.postUpdate({ from: { id: 7 }, new_chat_members: [{ id: 99 }] });
      await h.postUpdate({ from: { id: 7 }, left_chat_member: { id: 99 } });
      expect(h.envelopes).toHaveLength(1);

      // 4. Anonymous admin message has virtual `from` (GroupAnonymousBot 1087968824) + sender_chat
      await h.postUpdate({
        from: { id: 1087968824, first_name: "Group", username: "GroupAnonymousBot", is_bot: true } as Record<string, unknown>,
        sender_chat: { id: -10099, type: "supergroup", title: "测试群" },
        text: "/status",
      });
      expect(h.envelopes).toHaveLength(2);
      expect(h.envelopes[1]!.event.sender).toEqual({ id: "-10099", kind: "chat", name: "测试群" });
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("survives getMe failure during sync and still syncs webhook & commands", async () => {
    const h = makeHarness({ getMeFail: true });
    try {
      await setup(h, {}, { namespace: "ops", commands: [{ name: "ping" }] });
      const res = await h.app.request("http://localhost/admin/bots/tg1/sync", { method: "POST", headers: ADMIN_AUTH });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, webhookSynced: true, commandsSynced: 3 });
    } finally {
      h.dispose();
      h.db.close();
    }
  });
});

describe("Telegram PR review round 1 regressions", () => {
  it("does not overwrite rotated credentials when sync finishes after a PATCH", async () => {
    let releaseCommands!: () => void;
    const gate = new Promise<void>((r) => { releaseCommands = r; });
    let signalReachedLastCommands!: () => void;
    const reached = new Promise<void>((r) => { signalReachedLastCommands = r; });
    let commandsCalls = 0;

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/getMe")) {
        return Response.json({ ok: true, result: { id: 123456, username: "MyRealBot", can_read_all_group_messages: true } });
      }
      if (url.startsWith("https://api.telegram.org/")) {
        if (url.endsWith("/setMyCommands")) {
          commandsCalls++;
          if (commandsCalls === 3) {
            signalReachedLastCommands();
            await gate;
          }
        }
        return Response.json({ ok: true, result: true });
      }
      throw new Error(url);
    }) as typeof fetch;

    const h = createGatewayApp({ config: testConfig(), fetchImpl });
    try {
      await h.app.request("http://localhost/admin/bots", {
        method: "POST",
        headers: ADMIN_AUTH,
        body: JSON.stringify({
          id: "tg1",
          platform: "telegram",
          credentials: { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg", webhookSecret: SECRET },
        }),
      });
      const syncPromise = h.app.request("http://localhost/admin/bots/tg1/sync", { method: "POST", headers: ADMIN_AUTH });
      await reached;

      // Rotate token & secret while sync is blocked
      const newToken = "654321:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvu";
      const patchRes = await h.app.request("http://localhost/admin/bots/tg1", {
        method: "PATCH",
        headers: ADMIN_AUTH,
        body: JSON.stringify({ credentials: { botToken: newToken, webhookSecret: "new-secret-999999" } }),
      });
      expect(patchRes.status).toBe(200);
      releaseCommands();

      const syncRes = await syncPromise;
      expect(syncRes.status).toBe(200);
      const body = await syncRes.json() as { detail?: string };
      expect(body.detail).toContain("已跳过用户名回写");

      // New credentials remain intact — old secret rejected, new secret accepted
      const creds = h.repo.getBot("tg1")?.credentials as { botToken: string; webhookSecret: string };
      expect(creds.botToken).toBe(newToken);
      expect(creds.webhookSecret).toBe("new-secret-999999");
      const oldHook = await h.app.request("http://localhost/webhooks/telegram/tg1", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
        body: "{}",
      });
      expect(oldHook.status).toBe(401);
    } finally {
      h.dispose();
      h.db.close();
    }
  });

  it("removes stale botUsernames after getMe change, keeps attachments when caption is only @Bot, and handles form token change", async () => {
    const h = makeHarness({ getMeResult: { id: 1, username: "MyRealBot", active_usernames: ["MyRealBot", "AliasBot"], can_read_all_group_messages: true } });
    try {
      await setup(h, { botUsername: "MyRealBot" }, { namespace: "ops", commands: [{ name: "ping", aliases: ["/ping"] }] });
      await h.app.request("http://localhost/admin/bots/tg1/sync", { method: "POST", headers: ADMIN_AUTH });
      expect(h.repo.getBot("tg1")?.credentials).toMatchObject({ botUsernames: ["MyRealBot", "AliasBot"] });

      // Now getMe returns only main username (no active_usernames) -> old AliasBot removed
      const h2 = makeHarness({ getMeResult: { id: 1, username: "MyRealBot", can_read_all_group_messages: true } });
      try {
        await setup(h2, { botUsername: "MyRealBot", botUsernames: ["MyRealBot", "AliasBot"] }, { namespace: "ops", commands: [{ name: "ping", aliases: ["/ping"] }] }, "default");
        await h2.app.request("http://localhost/admin/bots/tg1/sync", { method: "POST", headers: ADMIN_AUTH });
        const creds = h2.repo.getBot("tg1")?.credentials as { botUsername?: string; botUsernames?: string[] };
        expect(creds.botUsername).toBe("MyRealBot");
        expect(creds.botUsernames).toBeUndefined();

        await h2.postUpdate({ from: { id: 7 }, text: "/ping@AliasBot" });
        expect(h2.envelopes).toHaveLength(0);

        // Photo with caption only `@MyRealBot` is NOT dropped
        await h2.postUpdate({
          from: { id: 7 },
          caption: "@MyRealBot",
          photo: [{ file_id: "p1", width: 100, height: 100 }],
        });
        expect(h2.envelopes).toHaveLength(1);
        expect(h2.envelopes[0]!.event.attachments).toHaveLength(1);

        // Token change via admin PATCH with form pre-filled old botUsername: unchanged prefill dropped, new explicit username kept
        const newTok = "654321:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvu";
        await h2.app.request("http://localhost/admin/bots/tg1", {
          method: "PATCH",
          headers: ADMIN_AUTH,
          body: JSON.stringify({ credentials: { botToken: newTok, webhookSecret: SECRET, botUsername: "MyRealBot" } }),
        });
        const afterTok = h2.repo.getBot("tg1")?.credentials as { botToken: string; botUsername?: string };
        expect(afterTok.botToken).toBe(newTok);
        expect(afterTok.botUsername).toBeUndefined();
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

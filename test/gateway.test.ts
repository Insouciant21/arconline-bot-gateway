import { sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaProxySigner } from "../src/render/media-proxy.js";
import { createGatewayApp } from "../src/app.js";
import type { BotB50Payload, BotJobPayload } from "../src/bridge/workers-client.js";
import type { GatewayConfig } from "../src/config.js";
import { decryptSecret, encryptSecret } from "../src/crypto/aes.js";
import { deriveEd25519Keys, signValidationChallenge, verifyWebhookSignature } from "../src/crypto/qq-ed25519.js";
import { openDatabase } from "../src/db/client.js";

function testConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 8787,
    host: "127.0.0.1",
    publicBaseUrl: "https://bot-gw.example",
    adminSecret: "admin-secret-xyz",
    masterKey: "master-key-xyz-0123456789",
    mediaSigningKey: "media-signing-xyz-0123456789",
    dbPath: ":memory:",
    syncPollIntervalMs: 1,
    syncPollTimeoutMs: 50,
    ...overrides,
  };
}

function makeSignedWebhookRequest(
  botId: string,
  botSecret: string,
  payload: unknown,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  const rawBody = JSON.stringify(payload);
  const { privateKey } = deriveEd25519Keys(botSecret);
  const signature = sign(null, Buffer.from(`${timestamp}${rawBody}`, "utf8"), privateKey).toString("hex");
  return new Request(`http://localhost/qq/webhook/${botId}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-timestamp": timestamp,
      "x-signature-ed25519": signature,
    },
    body: rawBody,
  });
}

function b50Fixture(id = "snap-01"): BotB50Payload {
  return {
    snapshotId: id,
    fetchedAt: "2026-11-27T01:00:00.000Z",
    potential: 12.654,
    weightedPotential: 12.654321,
    mediaStatus: "complete",
    potentialImageKey: `potential/${id}.image`,
    customImageKey: `custom/${id}-bg-12-abc123.jpg`,
    user: { name: "Hikari", userCode: "123456789", rating: 12.654 },
    stats: {
      top10Sum: 129.5,
      rest40Sum: 500.2,
      weightedExact: 12.653333,
      top10Avg: 12.95,
      top10Floor: 12.85,
      b50Avg: 12.594,
      b50Floor: 12.41,
    },
    best50: Array.from({ length: 50 }, (_, index) => ({
      songId: `song${index}`,
      difficulty: 2,
      score: 9900000 - index * 1000,
      rating: 13 - index / 100,
      clearType: 1,
      title: { zh: `曲目 ${index + 1}` },
    })),
  };
}

describe("crypto helpers", () => {
  it("encrypts and decrypts secrets with AES-256-GCM", () => {
    const encrypted = encryptSecret("super-secret-value", "my-master-key");
    expect(encrypted).not.toContain("super-secret-value");
    expect(decryptSecret(encrypted, "my-master-key")).toBe("super-secret-value");
  });

  it("signs and verifies QQ Ed25519 challenges and webhooks", () => {
    const secret = "short-secret";
    const sig = signValidationChallenge(secret, "1700000000", "hello-token");
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyWebhookSignature(secret, "1700000000", sig, "hello-token")).toBe(true);
    expect(verifyWebhookSignature(secret, "1700000000", sig, "tampered")).toBe(false);
  });
});

describe("gateway multi-bot & multi-instance routing", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) {
      cleanups.pop()?.();
    }
  });

  function setupGateway(opts: {
    syncBehavior?: "recorded" | "unchanged" | "fail";
    syncGate?: Promise<void>;
    job?: (request: Request, poll: number) => Promise<Pick<BotJobPayload, "status" | "ready" | "error">>;
    noticeGate?: Promise<void>;
    missingSnapshot?: boolean;
    mediaResponse?: (request: Request) => Response | Promise<Response>;
    failUrlUploadOnce?: boolean;
    config?: Partial<GatewayConfig>;
  } = {}) {
    const sentQqCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const bridgeCalls: Array<{ url: string; method: string; ready: string | null }> = [];
    const pendingTasks: Promise<void>[] = [];
    let pollCount = 0;
    let urlUploadFailed = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);

      if (url.href === "https://bots.qq.com/app/getAppAccessToken") {
        const body = JSON.parse(await req.text()) as { appId: string };
        return Response.json({ access_token: `token-for-${body.appId}`, expires_in: 7200 });
      }

      if (url.hostname === "api.bot.qq.com") {
        const body = JSON.parse(await req.text()) as Record<string, unknown>;
        sentQqCalls.push({ path: url.pathname, body });
        if (body.content === "正在同步最新 B50，请稍候…") await opts.noticeGate;
        if (url.pathname.endsWith("/files")) {
          if (opts.failUrlUploadOnce && !urlUploadFailed && typeof body.url === "string") {
            urlUploadFailed = true;
            return Response.json(
              { message: "富媒体文件上传超时", code: 850027, err_code: 40034003 },
              { status: 400 },
            );
          }
          return Response.json({ file_info: "file-info-xyz" });
        }
        return Response.json({ id: `qq-msg-${sentQqCalls.length}` });
      }

      bridgeCalls.push({ url: url.href, method: req.method, ready: req.headers.get("X-B50-Ready") });

      const starting = url.pathname === "/api/bot/sync";
      if (opts.job && (starting || url.pathname === "/api/bot/jobs/job-1")) {
        const job = { id: "job-1", kind: "sync", stage: "media", ...await opts.job(req, starting ? 0 : ++pollCount) };
        return starting ? Response.json({ jobId: job.id, status: job.status, job }, { status: 202 }) : Response.json(job);
      }

      if (url.hostname === "alice.workers.dev") {
        expect(req.headers.get("authorization")).toBe("Bearer alice-secret");
        if (url.pathname === "/api/bot/bind/verify") {
          const body = JSON.parse(await req.text()) as { code: string };
          if (body.code !== "GOOD1234") {
            return Response.json({ error: "绑定码无效", code: "BOT_BIND_CODE_INVALID" }, { status: 400 });
          }
          return Response.json({ verified: true, user: { name: "Alice", userCode: "111", rating: 12.654 } });
        }
        if (url.pathname === "/api/bot/sync") {
          await opts.syncGate;
          return Response.json({
            jobId: "job-1",
            status: "queued",
            job: { id: "job-1", kind: "sync", status: "queued", stage: "fetch" },
          }, { status: 202 });
        }
        if (url.pathname === "/api/bot/jobs/job-1") {
          pollCount++;
          if (opts.syncBehavior === "fail") {
            return Response.json({
              id: "job-1",
              kind: "sync",
              status: "failed",
              stage: "fetch",
              error: "Lowiro 维护中",
            });
          }
          if (pollCount === 1) {
            return Response.json({ id: "job-1", kind: "sync", status: "running", stage: "media" });
          }
          return Response.json({
            id: "job-1",
            kind: "sync",
            status: "succeeded",
            stage: "done",
            result: {
              recorded: opts.syncBehavior !== "unchanged",
              message: "ok",
            },
          });
        }
        if (url.pathname === "/api/bot/b50") {
          if (opts.missingSnapshot) return Response.json({ error: "missing" }, { status: 404 });
          return Response.json(b50Fixture("snap-alice"));
        }
        if (url.pathname === "/api/bot/profile") {
          return Response.json({ userCode: "123456789", name: "Alice", rating: 12.654 });
        }
        if (url.pathname.startsWith("/api/bot/media/")) {
          if (opts.mediaResponse) return opts.mediaResponse(req);
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { "content-type": "image/png", "content-length": "4" },
          });
        }
      }

      if (url.hostname === "bob.workers.dev") {
        expect(req.headers.get("authorization")).toBe("Bearer bob-secret");
        if (url.pathname === "/api/bot/profile") {
          return Response.json({ userCode: "987654321", name: "Bob", rating: 11.8 });
        }
        if (url.pathname === "/api/bot/bind/verify") {
          return Response.json({ verified: true, user: { name: "Bob", userCode: "987654321", rating: 11.8 } });
        }
      }

      return new Response("Not Found", { status: 404 });
    };

    const db = openDatabase(":memory:");
    const config = testConfig(opts.config);
    const { app, repo } = createGatewayApp({
      config,
      db,
      fetchImpl: fakeFetch,
      sleep: async () => {},
      scheduleBackground: (task) => {
        pendingTasks.push(task);
      },
    });
    cleanups.push(() => db.close());

    return {
      app,
      repo,
      sentQqCalls,
      bridgeCalls,
      flushBackground: async () => {
        await Promise.all(pendingTasks.splice(0));
      },
    };
  }

  function setupB50(options: Parameters<typeof setupGateway>[0]) {
    const gateway = setupGateway(options);
    gateway.repo.upsertBot({ id: "bot", appId: "2002", clientSecret: "secret" });
    gateway.repo.upsertInstance({ id: "alice", baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret", imageMode: "custom" });
    const send = async (id: string, content = "/b50") => {
      gateway.repo.setBinding("bot", "c2c", id, "alice");
      await gateway.app.request(makeSignedWebhookRequest("bot", "secret", {
        op: 0, id: `evt-${id}`, t: "C2C_MESSAGE_CREATE",
        d: { id, content, author: { user_openid: id } },
      }));
    };
    return { ...gateway, send };
  }

  it("answers text from the submitted job without polling or reusing it on the next query", async () => {
    const { send, flushBackground, sentQqCalls, bridgeCalls } = setupB50({
      job: async () => ({
        status: "queued",
        ready: { recorded: false, b50: { ...b50Fixture(), potentialImageKey: null, customImageKey: null } },
      }),
    });
    for (const id of ["first", "second"]) {
      await send(id, "/b50 text");
      await flushBackground();
    }
    expect(bridgeCalls.map(({ method, ready }) => [method, ready])).toEqual([["POST", "1"], ["POST", "1"]]);
    expect(sentQqCalls).toHaveLength(2);
    expect(sentQqCalls[0].body.content).toContain("B50 无变化，后台同步仍在进行");
    expect(sentQqCalls[0].body.content).toContain("曲目 1");
  });

  it("releases each mode as its data arrives and shares the running job with late messages", async () => {
    vi.useFakeTimers();
    try {
      const start = Promise.withResolvers<void>();
      const official = Promise.withResolvers<void>();
      const custom = Promise.withResolvers<void>();
      const { send, repo, flushBackground, sentQqCalls, bridgeCalls } = setupB50({
        config: { publicBaseUrl: null, syncPollTimeoutMs: 10_000 },
        job: async (_, poll) => {
          await [start, official, custom][poll].promise;
          const b50 = b50Fixture("ready");
          b50.mediaStatus = "processing";
          if (poll < 1) b50.potentialImageKey = null;
          if (poll < 2) b50.customImageKey = null;
          return { status: "running", ready: { b50, recorded: true } };
        },
      });
      const messages = () => sentQqCalls.filter(({ path }) => path.endsWith("/messages")).map(({ body }) => body);
      await send("custom");
      await send("text", "/b50 text");
      repo.updateInstance("alice", { imageMode: "official" });
      await send("official");
      start.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(messages()).toMatchObject([{ msg_id: "text", msg_type: 0, content: expect.stringContaining("后台同步仍在进行") }]);
      await send("late", "/b50 text");
      await vi.advanceTimersByTimeAsync(0);
      expect(messages().map((body) => body.msg_id)).toEqual(["text", "late"]);
      official.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(messages()[2]).toMatchObject({ msg_id: "official", msg_type: 7, msg_seq: 1 });
      await vi.advanceTimersByTimeAsync(2600);
      expect(messages()[3]).toMatchObject({ msg_id: "custom", msg_seq: 1, content: expect.stringContaining("请稍候") });
      custom.resolve();
      await flushBackground();
      expect(messages()).toHaveLength(5);
      expect(messages()[4]).toMatchObject({ msg_id: "custom", msg_type: 7, msg_seq: 2 });
      const calls = bridgeCalls.map(({ url, ready }) => [new URL(url).pathname, ready] as const);
      expect(calls.filter(([path]) => !path.includes("/media/"))).toEqual([
        ["/api/bot/sync", "1"],
        ["/api/bot/jobs/job-1", "1"],
        ["/api/bot/jobs/job-1", "1"],
      ]);
      expect(calls.filter(([path]) => path.includes("/media/"))).toEqual([
        ["/api/bot/media/potential/ready.image", null],
        ["/api/bot/media/custom/ready-bg-12-abc123.jpg", null],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["official", "custom"] as const)("uses a successful job only if it has the %s image", async (mode) => {
    const b50 = b50Fixture("ready");
    const { send, repo, flushBackground, bridgeCalls, sentQqCalls } = setupB50({
      job: async () => ({ status: "succeeded", ready: { b50, recorded: false } }),
    });
    repo.updateInstance("alice", { imageMode: mode });
    await send("ready");
    await flushBackground();
    expect(bridgeCalls).toHaveLength(1);
    expect(sentQqCalls[1].body).toMatchObject({ msg_type: 7, content: expect.stringContaining("B50 无变化") });
    if (mode === "official") b50.potentialImageKey = null;
    else b50.customImageKey = null;
    await send("missing");
    await flushBackground();
    expect(bridgeCalls).toHaveLength(3);
    expect(bridgeCalls[2]).toMatchObject({
      url: "https://alice.workers.dev/api/bot/b50" + (mode === "custom" ? "?ensureCustom=1" : ""), ready: null,
    });
    expect(sentQqCalls[3].body.msg_type).toBe(7);
  });

  it("isolates ready results when the instance secret or base URL changes", async () => {
    const gate = Promise.withResolvers<void>();
    const { send, repo, flushBackground, sentQqCalls, bridgeCalls } = setupB50({
      config: { syncPollTimeoutMs: 10_000 },
      job: async (request) => {
        await gate.promise;
        const b50 = b50Fixture();
        b50.user.name = new URL(request.url).hostname === "bob.workers.dev" ? "Bob"
          : request.headers.get("authorization") === "Bearer rotated" ? "Rotated" : "Alice";
        return { status: "running", ready: { b50, recorded: true } };
      },
    });
    await send("Alice", "/b50 text");
    repo.updateInstance("alice", { bridgeSecret: "rotated" });
    await send("Rotated", "/b50 text");
    repo.updateInstance("alice", { baseUrl: "https://bob.workers.dev" });
    await send("Bob", "/b50 text");
    gate.resolve();
    await flushBackground();
    expect(bridgeCalls).toHaveLength(3);
    expect(sentQqCalls).toHaveLength(3);
    for (const { body } of sentQqCalls) expect(body.content).toContain("[" + body.msg_id + "]");
  });

  it.each([false, true])("fetches fallback while progress is pending and orders the reply (missing=%s)", async (missingSnapshot) => {
    vi.useFakeTimers();
    try {
      const notice = Promise.withResolvers<void>();
      const start = Promise.withResolvers<void>();
      const { send, flushBackground, sentQqCalls, bridgeCalls } = setupB50({
        config: { syncPollTimeoutMs: 10_000 }, noticeGate: notice.promise, missingSnapshot,
        job: async () => {
          await start.promise;
          return { status: "failed", error: "连接失败", ready: { b50: b50Fixture(), recorded: true } };
        },
      });
      await send("progress", "/b50 text");
      await vi.advanceTimersByTimeAsync(2600);
      start.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(bridgeCalls.at(-1)?.url).toMatch(/\/api\/bot\/b50$/);
      expect(sentQqCalls).toHaveLength(1);
      notice.resolve();
      await flushBackground();
      expect(sentQqCalls.map(({ body }) => body.msg_seq)).toEqual([1, 2]);
      expect(sentQqCalls[1].body.content).toContain(missingSnapshot ? "尚无缓存" : "已回退");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares concurrent sync and polling, with separate snapshots per mode and replies per message", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const { send, flushBackground, bridgeCalls, sentQqCalls } = setupB50({
        syncGate: gate.promise, config: { syncPollTimeoutMs: 10_000 },
      });
      for (let index = 0; index < 10; index++) await send(String(index));
      await send("text", "/b50 text");
      await vi.advanceTimersByTimeAsync(2600);
      gate.resolve();
      await flushBackground();
      const calls = (path: string) => bridgeCalls.filter((call) => call.url.endsWith(path)).length;
      expect(calls("/sync")).toBe(1);
      expect(calls("/jobs/job-1")).toBe(2);
      expect(calls("/b50?ensureCustom=1")).toBe(1);
      expect(calls("/b50")).toBe(1);
      for (const id of [...Array.from({ length: 10 }, (_, index) => String(index)), "text"]) {
        const replies = sentQqCalls.filter((call) => call.body.msg_id === id);
        expect(replies.map((call) => call.body.msg_seq)).toEqual([1, 2]);
        expect(replies[1].body.msg_type).toBe(id === "text" ? 0 : 7);
      }
      await send("next");
      await flushBackground();
      expect(calls("/sync")).toBe(2);
      expect(calls("/b50?ensureCustom=1")).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets late arrivals keep polling after the first caller falls back", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const { send, flushBackground, bridgeCalls, sentQqCalls } = setupB50({
        syncGate: gate.promise, config: { syncPollTimeoutMs: 100 },
      });
      await send("early", "/b50 text");
      await vi.advanceTimersByTimeAsync(95);
      await send("late", "/b50 text");
      await vi.advanceTimersByTimeAsync(10);
      expect(sentQqCalls).toHaveLength(1);
      expect(sentQqCalls[0].body).toMatchObject({ msg_id: "early", content: expect.stringContaining("同步超时") });
      gate.resolve();
      await flushBackground();
      expect(sentQqCalls[1].body).toMatchObject({ msg_id: "late", content: expect.stringContaining("已同步最新") });
      expect(bridgeCalls.filter((call) => call.url.endsWith("/sync"))).toHaveLength(1);
      expect(bridgeCalls.filter((call) => call.url.endsWith("/b50"))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the later image deadline after text is ready and an earlier image request times out", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const { send, flushBackground, bridgeCalls, sentQqCalls } = setupB50({
        config: { syncPollTimeoutMs: 100 },
        job: async (_, poll) => {
          const b50 = b50Fixture();
          if (poll === 0) b50.customImageKey = null;
          else await gate.promise;
          return { status: "running", ready: { b50, recorded: true } };
        },
      });
      await send("early");
      await vi.advanceTimersByTimeAsync(90);
      await send("text", "/b50 text");
      await send("late");
      await vi.advanceTimersByTimeAsync(15);
      expect(sentQqCalls[0].body).toMatchObject({ msg_id: "text", msg_type: 0 });
      expect(sentQqCalls[2].body).toMatchObject({ msg_id: "early", content: expect.stringContaining("同步超时") });
      gate.resolve();
      await flushBackground();
      expect(sentQqCalls[4].body).toMatchObject({ msg_id: "late", content: expect.stringContaining("后台同步仍在进行") });
      expect(bridgeCalls.map(({ url }) => new URL(url).pathname)).toEqual([
        "/api/bot/sync", "/api/bot/jobs/job-1", "/api/bot/b50",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires abandoned syncs without disturbing a fresh group", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<void>();
      const { send, flushBackground, bridgeCalls, sentQqCalls } = setupB50({
        syncGate: gate.promise, config: { syncPollTimeoutMs: 100 },
      });
      await send("abandoned", "/b50 text");
      await vi.advanceTimersByTimeAsync(101);
      await send("fresh", "/b50 text");
      gate.resolve();
      await flushBackground();
      expect(bridgeCalls.filter((call) => call.url.endsWith("/sync"))).toHaveLength(2);
      expect(bridgeCalls.filter((call) => call.url.endsWith("/jobs/job-1"))).toHaveLength(2);
      expect(sentQqCalls[1].body).toMatchObject({ msg_id: "fresh", content: expect.stringContaining("已同步最新") });
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards HEAD to Workers without fetching the media body", async () => {
    const { app, bridgeCalls } = setupB50({
      mediaResponse: () => new Response(null, { headers: { "content-length": "8192", "content-type": "image/png" } }),
    });
    const token = new MediaProxySigner(testConfig().mediaSigningKey).sign("alice", "custom/poster.png");
    const response = await app.request(`/qq/media/${token}`, { method: "HEAD" });
    expect(bridgeCalls.map((call) => call.method)).toEqual(["HEAD"]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("8192");
    expect(response.body).toBeNull();
  });

  it("returns 502 when the upstream image fails before the first chunk", async () => {
    const { app } = setupB50({
      mediaResponse: () => new Response(new ReadableStream({
        start(controller) { controller.error(new Error("upstream disconnected")); },
      })),
    });
    const token = new MediaProxySigner(testConfig().mediaSigningKey).sign("alice", "custom/poster.png");
    expect((await app.request(`/qq/media/${token}`)).status).toBe(502);
  });

  it("aborts the upstream fetch when the client disconnects before headers", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const { app } = setupB50({
      mediaResponse: (request) => {
        started.resolve(request.signal);
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
        });
      },
    });
    const client = new AbortController();
    const token = new MediaProxySigner(testConfig().mediaSigningKey).sign("alice", "custom/poster.png");
    const response = app.request(`/qq/media/${token}`, { signal: client.signal });
    const upstream = await started.promise;
    client.abort();
    expect(upstream.aborted).toBe(true);
    expect((await response).status).toBe(502);
  });

  it("forwards media before the upstream stream ends without guessing a length", async () => {
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const { app } = setupB50({ mediaResponse: () => new Response(stream.readable) });
    const token = new MediaProxySigner(testConfig().mediaSigningKey).sign("alice", "custom/poster.png");
    const writer = stream.writable.getWriter();
    const chunk = new Uint8Array([1, 2, 3]);
    const write = writer.write(chunk);
    const response = await app.request(`/qq/media/${token}`);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.has("content-length")).toBe(false);
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(chunk);
    await write;
    await writer.close();
    expect((await reader.read()).done).toBe(true);
  });

  it("accepts exactly 5 MiB across multiple direct upload chunks", async () => {
    const { send, flushBackground, sentQqCalls } = setupB50({
      config: { publicBaseUrl: "" },
      mediaResponse: () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(3 * 1024 * 1024));
          controller.enqueue(new Uint8Array(2 * 1024 * 1024));
          controller.close();
        },
      })),
    });
    await send("limit");
    await flushBackground();
    expect(Buffer.byteLength(sentQqCalls[0].body.file_data as string, "base64")).toBe(5 * 1024 * 1024);
    expect(sentQqCalls[1].body.msg_type).toBe(7);
  });

  it.each([undefined, "1", "5242881"])("cancels oversized direct uploads with declared length %s", async (length) => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1));
    });
    const { send, flushBackground, sentQqCalls } = setupB50({
      config: { publicBaseUrl: "" },
      mediaResponse: () => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
        headers: length ? { "content-length": length } : {},
      }),
    });
    await send("large");
    await flushBackground();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(pull).toHaveBeenCalledTimes(length === "5242881" ? 0 : 2);
    expect(sentQqCalls).toHaveLength(1);
    expect(sentQqCalls[0].body.msg_type).toBe(0);
  });

  it("handles OpCode 13 validation and rejects tampered webhooks", async () => {
    const { app, repo } = setupGateway();
    repo.upsertBot({ id: "bot-a", appId: "1001", clientSecret: "secret-a" });

    const validationRes = await app.request(new Request("http://localhost/qq/webhook/bot-a", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: 13, d: { plain_token: "abc_123-XYZ", event_ts: "1700000000" } }),
    }));
    expect(validationRes.status).toBe(200);
    const validationBody = await validationRes.json() as { plain_token: string; signature: string };
    expect(validationBody.plain_token).toBe("abc_123-XYZ");
    expect(verifyWebhookSignature("secret-a", "1700000000", validationBody.signature, "abc_123-XYZ")).toBe(true);

    // Reject JSON-shaped plain_token so op=13 cannot act as a signing oracle for op=0 forgery.
    const oracleAttempt = await app.request(new Request("http://localhost/qq/webhook/bot-a", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: 13, d: { plain_token: "{\"op\":0}", event_ts: "1700000000" } }),
    }));
    expect(oracleAttempt.status).toBe(400);

    // Reject stale timestamps (> 5 min old) even with valid signature.
    const staleRes = await app.request(makeSignedWebhookRequest(
      "bot-a",
      "secret-a",
      { op: 0, id: "evt-stale", t: "C2C_MESSAGE_CREATE", d: {} },
      "1700000000",
    ));
    expect(staleRes.status).toBe(401);

    const badSigRes = await app.request(new Request("http://localhost/qq/webhook/bot-a", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-signature-timestamp": "170000",
        "x-signature-ed25519": "0".repeat(128),
      },
      body: JSON.stringify({ op: 0, id: "evt-1", t: "C2C_MESSAGE_CREATE", d: {} }),
    }));
    expect(badSigRes.status).toBe(401);
  });

  it("manages bots & instances via admin API and deduplicates webhook events", async () => {
    const { app, sentQqCalls, flushBackground } = setupGateway();

    const unauth = await app.request("/admin/bots");
    expect(unauth.status).toBe(401);

    const addBot = await app.request("/admin/bots", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret-xyz", "content-type": "application/json" },
      body: JSON.stringify({ id: "bot-a", appId: "1001", clientSecret: "secret-a" }),
    });
    expect(addBot.status).toBe(201);

    const addInstA = await app.request("/admin/instances", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret-xyz", "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret" }),
    });
    expect(addInstA.status).toBe(201);

    const addInstB = await app.request("/admin/instances", {
      method: "POST",
      headers: { authorization: "Bearer admin-secret-xyz", "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "https://bob.workers.dev", bridgeSecret: "bob-secret" }),
    });
    expect(addInstB.status).toBe(201);

    const evtPayload = {
      op: 0,
      id: "evt-help-1",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-1", content: "/help", timestamp: "2026-11-27T01:00:00Z", author: { user_openid: "u1" } },
    };

    const res1 = await app.request(makeSignedWebhookRequest("bot-a", "secret-a", evtPayload));
    expect(res1.status).toBe(200);
    await flushBackground();
    expect(sentQqCalls).toHaveLength(1);

    // Duplicate event_id should be ignored
    const res2 = await app.request(makeSignedWebhookRequest("bot-a", "secret-a", evtPayload));
    expect(res2.status).toBe(200);
    await flushBackground();
    expect(sentQqCalls).toHaveLength(1);
  });

  it("binds users to separate instances on the same bot and serves /b50 via signed media proxy", async () => {
    const { app, repo, sentQqCalls, flushBackground } = setupGateway({ syncBehavior: "unchanged" });
    repo.upsertBot({ id: "shared-bot", appId: "2002", clientSecret: "shared-secret" });
    repo.upsertInstance({ id: "alice", baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret" });
    repo.upsertInstance({ id: "bob", baseUrl: "https://bob.workers.dev", bridgeSecret: "bob-secret" });

    // User 1 binds to alice
    await app.request(makeSignedWebhookRequest("shared-bot", "shared-secret", {
      op: 0,
      id: "evt-bind-1",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-b1", content: "/bind alice:GOOD1234", timestamp: "2026-11-27T01:00:00Z", author: { user_openid: "user-1" } },
    }));
    // User 2 binds to bob
    await app.request(makeSignedWebhookRequest("shared-bot", "shared-secret", {
      op: 0,
      id: "evt-bind-2",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-b2", content: "/bind bob:ANYCODE", timestamp: "2026-11-27T01:00:00Z", author: { user_openid: "user-2" } },
    }));
    await flushBackground();

    expect(repo.getBinding("shared-bot", "c2c", "user-1")?.instanceId).toBe("alice");
    expect(repo.getBinding("shared-bot", "c2c", "user-2")?.instanceId).toBe("bob");
    expect(sentQqCalls[0].body.content).toContain("alice");
    expect(sentQqCalls[1].body.content).toContain("bob");

    sentQqCalls.length = 0;

    // User 1 requests /b50 -> triggers sync -> polls -> uploads image via /qq/media/:token -> sends msg_type 7
    await app.request(makeSignedWebhookRequest("shared-bot", "shared-secret", {
      op: 0,
      id: "evt-b50-1",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-b50", content: "/b50", timestamp: "2026-11-27T01:01:00Z", author: { user_openid: "user-1" } },
    }));
    await flushBackground();

    expect(sentQqCalls).toHaveLength(2);
    expect(sentQqCalls[0].path).toBe("/v2/users/user-1/files");
    const signedUrl = sentQqCalls[0].body.url as string;
    expect(signedUrl).toMatch(/^https:\/\/bot-gw\.example\/qq\/media\//);

    // Verify QQ server fetching the signed proxy URL works and rejects tampered tokens
    const proxyPath = new URL(signedUrl).pathname;
    const mediaRes = await app.request(proxyPath);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));

    const badProxyRes = await app.request(`${proxyPath}tampered`);
    expect(badProxyRes.status).toBe(401);

    expect(sentQqCalls[1].path).toBe("/v2/users/user-1/messages");
    expect(sentQqCalls[1].body.msg_type).toBe(7);
    expect(sentQqCalls[1].body.msg_id).toBe("msg-b50");
    expect(sentQqCalls[1].body.content).toContain("B50 无变化");
  });

  it("falls back to cached B50 with notice when sync fails", async () => {
    const { app, repo, sentQqCalls, flushBackground } = setupGateway({
      syncBehavior: "fail",
      config: { publicBaseUrl: null },
    });
    repo.upsertBot({ id: "bot-a", appId: "1001", clientSecret: "secret-a" });
    repo.upsertInstance({ id: "alice", baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret" });
    repo.setBinding("bot-a", "c2c", "user-1", "alice");

    await app.request(makeSignedWebhookRequest("bot-a", "secret-a", {
      op: 0,
      id: "evt-b50-fail",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-fail", content: "/b50", timestamp: "2026-11-27T01:02:00Z", author: { user_openid: "user-1" } },
    }));
    await flushBackground();

    expect(sentQqCalls).toHaveLength(2);
    expect(sentQqCalls[0].path).toBe("/v2/users/user-1/files");
    expect(typeof sentQqCalls[0].body.file_data).toBe("string");
    expect(sentQqCalls[1].body.msg_type).toBe(7);
    expect(sentQqCalls[1].body.content).toContain("Lowiro 维护中");
    expect(sentQqCalls[1].body.content).toContain("已回退发送最近一次缓存 B50");
  });

  it("delivers pre-rendered custom B50 image and requests ensureCustom=1 when imageMode is custom", async () => {
    const { app, repo, sentQqCalls, bridgeCalls, flushBackground } = setupGateway({ syncBehavior: "unchanged" });
    repo.upsertBot({ id: "bot-c", appId: "1002", clientSecret: "secret-c" });
    repo.upsertInstance({ id: "alice", baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret", imageMode: "custom" });
    repo.setBinding("bot-c", "c2c", "user-1", "alice");

    await app.request(makeSignedWebhookRequest("bot-c", "secret-c", {
      op: 0,
      id: "evt-b50-custom",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-custom", content: "/b50", timestamp: "2026-11-27T01:03:00Z", author: { user_openid: "user-1" } },
    }));
    await flushBackground();

    expect(bridgeCalls.some((call) => call.url.endsWith("/api/bot/b50?ensureCustom=1"))).toBe(true);
    expect(sentQqCalls).toHaveLength(2);
    const proxyPath = new URL(sentQqCalls[0].body.url as string).pathname;
    const mediaRes = await app.request(proxyPath);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-length")).toBe("4");
    expect(sentQqCalls[1].body.msg_type).toBe(7);
  });

  it("retries the same custom B50 image via direct file_data when QQ URL upload times out", async () => {
    const { app, repo, sentQqCalls, bridgeCalls, flushBackground } = setupGateway({
      syncBehavior: "unchanged",
      failUrlUploadOnce: true,
    });
    repo.upsertBot({ id: "bot-d", appId: "1003", clientSecret: "secret-d" });
    repo.upsertInstance({ id: "alice", baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret", imageMode: "custom" });
    repo.setBinding("bot-d", "c2c", "user-1", "alice");

    await app.request(makeSignedWebhookRequest("bot-d", "secret-d", {
      op: 0,
      id: "evt-b50-url-timeout",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "msg-retry", content: "/b50", timestamp: "2026-11-27T01:04:00Z", author: { user_openid: "user-1" } },
    }));
    await flushBackground();

    // Expect: 1) failed URL upload for custom, 2) direct file_data upload for the SAME custom key, 3) message send
    expect(sentQqCalls).toHaveLength(3);
    expect(typeof sentQqCalls[0].body.url).toBe("string");
    expect(typeof sentQqCalls[1].body.file_data).toBe("string");
    expect(sentQqCalls[2].body.msg_type).toBe(7);
    expect(bridgeCalls.some((call) => call.url.includes("/api/bot/media/custom/"))).toBe(true);
    expect(bridgeCalls.some((call) => call.url.includes("/api/bot/media/potential/"))).toBe(false);
  });

  it("serves /admin UI, supports cookie login/logout, patch, and instance connectivity check", async () => {
    const { app } = setupGateway();

    const uiRes = await app.request("/admin");
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get("content-type")).toContain("text/html");
    expect(uiRes.headers.get("x-frame-options")).toBe("DENY");
    expect(await uiRes.text()).toContain("ArcOnline QQ Gateway");

    const faviconRes = await app.request("/admin/favicon.svg");
    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get("content-type")).toContain("image/svg+xml");

    const traversalRes = await app.request("/admin/_astro/..%2F..%2Fpackage.json");
    expect(traversalRes.status).toBe(404);

    const badLogin = await app.request("/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "wrong-secret" }),
    });
    expect(badLogin.status).toBe(401);

    const okLogin = await app.request("/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "admin-secret-xyz" }),
    });
    expect(okLogin.status).toBe(200);
    const cookie = okLogin.headers.get("set-cookie")!.split(";")[0];

    const sessionRes = await app.request("/admin/session", { headers: { cookie } });
    expect(sessionRes.status).toBe(200);
    expect(await sessionRes.json()).toEqual({ authenticated: true, publicBaseUrl: "https://bot-gw.example", authMode: "password" });

    const createBot = await app.request("/admin/bots", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ id: "main", appId: "3003", clientSecret: "sec-3" }),
    });
    expect(createBot.status).toBe(201);

    const toggleBot = await app.request("/admin/bots/main", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleBot.status).toBe(200);
    expect((await toggleBot.json() as { bot: { enabled: boolean } }).bot.enabled).toBe(false);

    const createInst = await app.request("/admin/instances", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "https://alice.workers.dev", bridgeSecret: "alice-secret" }),
    });
    expect(createInst.status).toBe(201);
    const createdInst = await createInst.json() as { instance: { id: string; label: string } };
    expect(createdInst.instance.id).toBe("123456789");
    expect(createdInst.instance.label).toBe("Alice");

    const testConn = await app.request("/admin/instances/123456789/test", {
      method: "POST",
      headers: { cookie },
    });
    expect(testConn.status).toBe(200);
    const connBody = await testConn.json() as { ok: boolean; message: string };
    expect(connBody.ok).toBe(true);
    expect(connBody.message).toContain("Hikari");

    const badOriginPatch = await app.request("/admin/bots/main", {
      method: "PATCH",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(badOriginPatch.status).toBe(403);

    // SSRF guard rejects non-https, loopback, private IP, and single-label Docker service URLs.
    for (const badUrl of ["http://alice.workers.dev", "https://127.0.0.1:8787", "https://localhost", "https://1panel-postgresql-hotp"]) {
      const ssrfRes = await app.request("/admin/instances", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: badUrl, bridgeSecret: "s" }),
      });
      expect(ssrfRes.status).toBe(400);
    }

    const badOriginLogout = await app.request("/admin/logout", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(badOriginLogout.status).toBe(403);

    const logoutRes = await app.request("/admin/logout", { method: "POST", headers: { cookie } });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

    // Reusing the revoked cookie must fail server-side.
    const afterLogout = await app.request("/admin/session", { headers: { cookie } });
    expect(afterLogout.status).toBe(401);
  });
});

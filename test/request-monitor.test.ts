import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { RequestMonitor, type RequestMonitorSnapshot, type RequestRecord } from "../src/core/request-monitor.js";
import { openDatabase } from "../src/db/client.js";
import { RequestHistory, REQUEST_CAPACITY } from "../src/db/request-history.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

it("correlates concurrent webhooks with downstream results using protected, redacted records", async () => {
  const delayed = Promise.withResolvers<Response>();
  const firstReplyGate = Promise.withResolvers<void>();
  const pending: Promise<void>[] = [];
  let deferredToken = "";
  const webhookSecret = "fixture-webhook-secret";
  const botToken = "fixture-bot-token";
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const gateway = createGatewayApp({
    config: loadConfig({ DB_PATH: ":memory:", MASTER_KEY: "fixture", ADMIN_SECRET: "fixture-admin" }),
    scheduleBackground: (task) => pending.push(task),
    fetchImpl: async (url, init) => {
      if (String(url).startsWith("https://worker.example.com/")) {
        const envelope = JSON.parse(String(init?.body)) as CanonicalEventEnvelope;
        if (envelope.event.messageId === "71") return delayed.promise;
        if (envelope.event.messageId === "73") {
          deferredToken = envelope.reply.token;
          return Response.json({ action: "defer", pendingNotice: {
            delayMs: 30_000, message: { type: "text", text: "private-pending-notice" },
          } }, { status: 202 });
        }
        return Response.json({ action: "reply", messages: [{ type: "text", text: "private-reply-body" }] });
      }
      expect(String(url)).toContain("https://api.telegram.org/");
      const { text } = JSON.parse(String(init?.body)) as { text: string };
      if (text === "private-pending-notice") {
        return Response.json({ ok: true, result: { message_id: 74 } });
      }
      if (text === "private-deferred-reply-a") await firstReplyGate.promise;
      if (text.startsWith("private-deferred-reply-")) {
        return Response.json({ ok: false, error_code: 400, description: "private-rejection" }, { status: 400 });
      }
      return Response.json({ ok: false, error_code: 429, description: "private-upstream-error" }, { status: 429 });
    },
  });
  const viaAdmin = async (query = "") => {
    const response = await gateway.app.request(`/admin/requests${query}`, {
      headers: { authorization: "Bearer fixture-admin" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return await response.json() as RequestMonitorSnapshot;
  };
  const webhook = (id: number) => gateway.app.request("/webhooks/telegram/fixture-bot?private-query", {
    method: "POST",
    headers: { "content-type": "application/json", "x-request-id": "untrusted-request-id", "x-telegram-bot-api-secret-token": webhookSecret },
    body: JSON.stringify({ update_id: id, message: {
      message_id: id, text: "private-message-body", from: { id: 2957831 }, chat: { id: -546831, type: "supergroup" },
    } }),
  });

  try {
    expect((await gateway.app.request("/admin/requests")).status).toBe(401);
    expect((await gateway.app.request("/health")).headers.get("x-request-id")).toBeNull();
    gateway.repo.upsertBot({ id: "fixture-bot", platform: "telegram", credentials: { botToken, webhookSecret } });
    const { apiToken } = gateway.repo.createWorker({
      id: "fixture-worker", name: "Fixture worker", endpointUrl: "https://worker.example.com/private-endpoint",
    });
    gateway.repo.upsertGrant({ botId: "fixture-bot", workerId: "fixture-worker", inboundMode: "default", allowedScenes: ["group"] });

    const [first, second] = await Promise.all([webhook(71), webhook(72)]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstId = first.headers.get("x-request-id");
    const secondId = second.headers.get("x-request-id");
    expect(firstId).toMatch(/^[a-f0-9-]{36}$/);
    expect(secondId).toMatch(/^[a-f0-9-]{36}$/);
    expect(firstId).not.toBe(secondId);
    const trace = await viaAdmin(`?requestId=${firstId}`);
    expect(trace).toMatchObject({ count: 3, inProgress: 2, records: [
      { kind: "incoming", requestId: firstId, httpStatus: 200, code: "WEBHOOK_ACCEPTED", operation: "POST /webhooks/:platform/:botId" },
      { kind: "routing", requestId: firstId, parentId: firstId, outcome: "running", code: "ROUTE_DEFAULT" },
      { kind: "worker", requestId: firstId, outcome: "running", botId: "fixture-bot", workerId: "fixture-worker" },
    ] });
    expect(trace.records[2].parentId).toBe(trace.records[1].id);

    delayed.resolve(Response.json({ error: "private-worker-error" }));
    await Promise.all(pending);
    expect(await viaAdmin(`?requestId=${firstId}&errorsOnly=1`)).toMatchObject({ count: 2, errors: 2, inProgress: 0, records: [
      { kind: "routing", outcome: "error", code: "ROUTE_DELIVERY_FAILED" },
      { kind: "worker", httpStatus: 200, outcome: "error", code: "WORKER_PROTOCOL_ERROR", requestId: firstId },
    ] });
    expect(await viaAdmin(`?requestId=${secondId}&kind=platform`)).toMatchObject({ count: 1, records: [
      { kind: "platform", httpStatus: 429, outcome: "error", platformCode: 429, deliveryState: "rejected",
        retryable: true, retryAfterSeconds: 1, requestId: secondId },
    ] });

    const deferred = await webhook(73);
    const originalId = deferred.headers.get("x-request-id");
    await Promise.all(pending);
    expect(deferredToken).toBeTruthy();
    const sendReply = (text: string) => gateway.app.request("/v1/replies", {
      method: "POST", headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ replyToken: deferredToken, message: { type: "text", text } }),
    });
    const replies = Promise.all([sendReply("private-deferred-reply-a"), sendReply("private-deferred-reply-b")]);
    try {
      await vi.waitFor(async () => {
        const running = await viaAdmin(`?requestId=${originalId}&kind=incoming&outcome=running`);
        expect(running.count).toBe(2);
      });
    } finally {
      firstReplyGate.resolve();
      await replies;
    }
    const responses = await replies;
    expect(responses.map((response) => response.status)).toEqual([422, 422]);
    const replyIds = responses.map((response) => response.headers.get("x-request-id"));
    expect(new Set([originalId, ...replyIds]).size).toBe(3);
    const linkedTrace = await vi.waitFor(async () => {
      const result = await viaAdmin(`?requestId=${replyIds[1]}`);
      expect(result.records).toContainEqual(expect.objectContaining({ kind: "platform", outcome: "ok" }));
      return result;
    });
    expect(linkedTrace.traceId).toBe(originalId);
    expect(linkedTrace.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "worker", code: "WORKER_DEFERRED", requestId: originalId }),
      expect.objectContaining({ kind: "platform", outcome: "ok", requestId: originalId,
        parentId: linkedTrace.records.find((record) => record.kind === "routing")?.id }),
      ...replyIds.flatMap((replyId) => [
        expect.objectContaining({ kind: "incoming", code: "DELIVERY_REJECTED", requestId: replyId, traceId: originalId }),
        expect.objectContaining({ kind: "platform", outcome: "error", requestId: replyId, parentId: replyId, traceId: originalId }),
      ]),
    ]));
    expect(await viaAdmin("?platform=telegram&botId=fixture-bot&workerId=fixture-worker&outcome=error&kind=worker"))
      .toMatchObject({ count: 1, records: [{ code: "WORKER_PROTOCOL_ERROR" }] });

    expect((await gateway.app.request("/v1/bots", { headers: { authorization: `Bearer ${apiToken}` } })).status).toBe(200);
    expect((await gateway.app.request("/media/private-download-token")).status).toBe(401);
    const records = (await viaAdmin()).records;
    expect(records).toContainEqual(expect.objectContaining({ operation: "GET /v1/bots", workerId: "fixture-worker" }));
    expect(records).toContainEqual(expect.objectContaining({ operation: "GET /media/:token", httpStatus: 401, code: "MEDIA_TOKEN_INVALID" }));
    expect(JSON.stringify(records)).not.toMatch(/private-|untrusted-request-id|2957831|546831|fixture-(bot-token|webhook-secret)|\/health|\/admin/);
    expect(JSON.stringify(records)).not.toContain(apiToken);
    expect(JSON.stringify(gateway.db.prepare("SELECT data FROM request_history").all())).not.toContain(deferredToken);
  } finally {
    delayed.resolve(new Response(null, { status: 204 }));
    await Promise.allSettled(pending);
    consoleError.mockRestore();
    gateway.dispose();
    gateway.db.close();
  }
});

it("pages through records with the same start time and bounds stored history", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const db = openDatabase(":memory:");
  try {
    const history = new RequestHistory(db);
    const monitor = new RequestMonitor(history);
    const now = Date.now();
    function* operations(): Generator<RequestRecord> {
      for (let i = 0; i <= REQUEST_CAPACITY; i++) {
        yield {
          id: String(i), requestId: String(i), traceId: String(i), operation: `GET ${i}`, kind: "incoming",
          startedAt: now, durationMs: 12, httpStatus: 200, outcome: "ok",
        };
      }
    }
    history.write(operations());
    const snapshot = monitor.snapshot();
    expect(snapshot.count).toBe(REQUEST_CAPACITY);
    expect(snapshot.records).toHaveLength(100);
    expect(snapshot.records[0].operation).toBe(`GET ${REQUEST_CAPACITY}`);
    const next = monitor.snapshot({ cursor: snapshot.nextCursor! });
    expect(next.records[0].operation).toBe(`GET ${REQUEST_CAPACITY - 100}`);
    expect(next.count).toBe(snapshot.count);
    expect(snapshot.p95Ms).toBe(12);
    vi.setSystemTime(Date.now() + snapshot.windowMs + 1);
    expect(monitor.snapshot()).toMatchObject({ count: 0, records: [], p95Ms: null });
    expect(monitor.snapshot({ hours: 168 }).count).toBe(REQUEST_CAPACITY);
    vi.setSystemTime(now + snapshot.retentionMs + 1);
    expect(monitor.snapshot({ hours: 168 }).count).toBe(0);
    new RequestHistory(db);
    expect(db.prepare("SELECT count(*) AS count FROM request_history").get()?.count).toBe(0);
  } finally {
    db.close();
    vi.useRealTimers();
  }
});

it("keeps history across gateway restarts and marks persisted unfinished work interrupted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gateway-request-history-"));
  const config = loadConfig({ DB_PATH: join(dir, "gateway.db"), MASTER_KEY: "fixture", ADMIN_SECRET: "fixture-admin" });
  const gateway = createGatewayApp({ config });
  const blocked = Promise.withResolvers<void>();
  const pending = gateway.requestMonitor.observe({ kind: "worker", operation: "POST event" }, () => blocked.promise);
  try {
    const response = await gateway.app.request("/media/private-token");
    expect(response.status).toBe(401);
    const requestId = response.headers.get("x-request-id");
    gateway.dispose();
    gateway.db.close();

    const restarted = createGatewayApp({ config });
    try {
      const admin = await restarted.app.request("/admin/requests", { headers: { authorization: "Bearer fixture-admin" } });
      expect(await admin.json()).toMatchObject({ count: 2, inProgress: 0, records: [
        { requestId, operation: "GET /media/:token", outcome: "error", code: "MEDIA_TOKEN_INVALID" },
        { operation: "POST event", outcome: "interrupted", code: "GATEWAY_RESTARTED", durationMs: null },
      ] });
    } finally {
      restarted.dispose();
      restarted.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    // The first process is gone in this scenario. Its unfinished action never settles.
    void pending;
  }
});

it("retries buffered writes after a storage failure without changing the gateway response", async () => {
  const db = openDatabase(":memory:");
  const gateway = createGatewayApp({
    db, config: loadConfig({ DB_PATH: ":memory:", MASTER_KEY: "fixture", ADMIN_SECRET: "fixture-admin" }),
  });
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    db.exec(`CREATE TRIGGER reject_request_history BEFORE INSERT ON request_history
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    expect((await gateway.app.request("/v1/bots")).status).toBe(401);
    expect(gateway.requestMonitor.snapshot()).toMatchObject({ count: 0, writePending: 1 });
    db.exec("DROP TRIGGER reject_request_history");
    expect(gateway.requestMonitor.snapshot()).toMatchObject({ count: 1, writePending: 0, records: [
      { code: "UNAUTHORIZED", httpStatus: 401 },
    ] });
  } finally {
    consoleError.mockRestore();
    gateway.dispose();
    db.close();
  }
});

it("computes P50, P95 and per-kind latency stats with operation filtering", () => {
  const db = openDatabase(":memory:");
  try {
    const history = new RequestHistory(db);
    const now = Date.now();
    const record = (id: string, kind: RequestRecord["kind"], operation: string, durationMs: number | null): RequestRecord => ({
      id, requestId: id, traceId: "t1", kind, operation, startedAt: now - 1_000, durationMs, httpStatus: 200, outcome: "ok",
    });
    history.write([
      record("1", "incoming", "POST /webhooks/qq/:botId", 10),
      record("2", "worker", "POST event", 20),
      record("3", "platform", "sendMessage (image)", 5_000),
      record("4", "platform", "sendMessage (image)", 7_000),
    ]);
    const base = new RequestMonitor(history).snapshot({ hours: 1 });
    expect(base.p50Ms).toBe(20);
    expect(base.p95Ms).toBe(7_000);
    expect(base.byKind.map((row) => [row.kind, row.p95Ms])).toEqual([
      ["incoming", 10], ["routing", null], ["worker", 20], ["platform", 7_000],
    ]);
    const onlyPlatform = new RequestMonitor(history).snapshot({ hours: 1, kind: "platform" });
    expect(onlyPlatform.count).toBe(2);
    expect(onlyPlatform.byKind.find((row) => row.kind === "worker")?.count).toBe(1);
    const byOp = new RequestMonitor(history).snapshot({ hours: 1, operation: "sendMessage (image)" });
    expect(byOp).toMatchObject({ count: 2, p50Ms: 5_000, p95Ms: 7_000 });
    expect(byOp.operations).toContain("sendMessage (image)");
  } finally {
    db.close();
  }
});

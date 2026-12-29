import { expect, it, vi } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { RequestMonitor, type RequestMonitorSnapshot } from "../src/core/request-monitor.js";
import type { CanonicalEventEnvelope } from "../src/protocol/types.js";

it("correlates concurrent webhooks with downstream results using protected, redacted records", async () => {
  const delayed = Promise.withResolvers<Response>();
  const pending: Promise<void>[] = [];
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
        return Response.json({ action: "reply", messages: [{ type: "text", text: "private-reply-body" }] });
      }
      expect(String(url)).toContain("https://api.telegram.org/");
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
    expect(await viaAdmin(`?requestId=${firstId}`)).toMatchObject({ count: 2, inProgress: 1, records: [
      { kind: "worker", requestId: firstId, outcome: "running", botId: "fixture-bot", workerId: "fixture-worker" },
      { kind: "incoming", requestId: firstId, httpStatus: 200, operation: "POST /webhooks/:platform/:botId" },
    ] });

    delayed.resolve(Response.json({ error: "private-worker-error" }));
    await Promise.all(pending);
    expect(await viaAdmin(`?requestId=${firstId}&errorsOnly=1`)).toMatchObject({ count: 1, errors: 1, inProgress: 0, records: [
      { kind: "worker", httpStatus: 200, outcome: "error", requestId: firstId },
    ] });
    expect(await viaAdmin(`?requestId=${secondId}&kind=platform`)).toMatchObject({ count: 1, records: [
      { kind: "platform", httpStatus: 429, outcome: "error", platformCode: 429, deliveryState: "rejected", requestId: secondId },
    ] });

    expect((await gateway.app.request("/v1/bots", { headers: { authorization: `Bearer ${apiToken}` } })).status).toBe(200);
    expect((await gateway.app.request("/media/private-download-token")).status).toBe(401);
    const records = (await viaAdmin()).records;
    expect(records).toContainEqual(expect.objectContaining({ operation: "GET /v1/bots", workerId: "fixture-worker" }));
    expect(records).toContainEqual(expect.objectContaining({ operation: "GET /media/:token", httpStatus: 401 }));
    expect(JSON.stringify(records)).not.toMatch(/private-|untrusted-request-id|2957831|546831|fixture-(bot-token|webhook-secret)|\/health|\/admin/);
    expect(JSON.stringify(records)).not.toContain(apiToken);
  } finally {
    delayed.resolve(new Response(null, { status: 204 }));
    await Promise.allSettled(pending);
    consoleError.mockRestore();
    gateway.dispose();
    gateway.db.close();
  }
});

it("limits retained history, returned rows, and the time window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const monitor = new RequestMonitor();
    const add = (i: number) => monitor.observe({ kind: "incoming", operation: `GET ${i}` }, async () => {});
    for (let i = 0; i < 2_001; i++) await add(i);
    const snapshot = monitor.snapshot();
    expect(snapshot.count).toBe(2_000);
    expect(snapshot.records).toHaveLength(100);
    expect(snapshot.records[0].operation).toBe("GET 2000");
    vi.setSystemTime(Date.now() + snapshot.windowMs + 1);
    expect(monitor.snapshot()).toMatchObject({ count: 0, records: [], p95Ms: null });
  } finally {
    vi.useRealTimers();
  }
});

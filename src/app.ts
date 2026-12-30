import { Hono } from "hono";
import { routePath } from "hono/route";
import type { DatabaseSync } from "node:sqlite";
import { QqAdapter } from "./adapters/qq.js";
import { AdapterRegistry } from "./adapters/registry.js";
import { TelegramAdapter } from "./adapters/telegram.js";
import type { JwksResolver } from "./auth/access.js";
import type { GatewayConfig } from "./config.js";
import { AdminEventHub } from "./core/admin-events.js";
import { ReplyCoordinator } from "./core/reply-coordinator.js";
import { RequestMonitor } from "./core/request-monitor.js";
import { GatewayRouter } from "./core/router.js";
import { WorkerClient } from "./core/worker-client.js";
import { openDatabase } from "./db/client.js";
import { GatewayRepository } from "./db/repositories.js";
import { RequestHistory } from "./db/request-history.js";
import { MediaStore } from "./media/store.js";
import { MarkdownImageHost } from "./media/markdown-images.js";
import { ReplyTokenSigner } from "./protocol/signing.js";
import { QqApiClient } from "./qq/client.js";
import { QqTokenManager } from "./qq/token.js";
import { connectQqWebSocket } from "./qq/websocket.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createMediaRoutes } from "./routes/media.js";
import { createV1Routes } from "./routes/v1.js";
import { acceptPlatformEvent, createWebhookRoutes } from "./routes/webhooks.js";
import type { BotRecord } from "./db/repositories.js";
import type { AdapterWebhookResult } from "./adapters/types.js";
import type { QqCredentials } from "./protocol/types.js";

interface GatewayAppOptions {
  config: GatewayConfig;
  db?: DatabaseSync;
  fetchImpl?: typeof fetch;
  scheduleBackground?: (task: Promise<void>) => void;
  nowSeconds?: () => number;
  accessJwks?: JwksResolver;
  sseHeartbeatMs?: number;
  maxSseClients?: number;
  openQqSocket?: (url: string) => WebSocket;
}

export function createGatewayApp(options: GatewayAppOptions) {
  const db = options.db ?? openDatabase(options.config.dbPath);
  let adminEvents: AdminEventHub | undefined;
  let syncQqSockets: (() => void) | undefined;
  const repo = new GatewayRepository(db, options.config.masterKey, (reason) => {
    adminEvents?.notify(reason);
    if (reason === "bots") syncQqSockets?.();
  });
  adminEvents = new AdminEventHub(
    () => ({
      bots: repo.listBots(),
      workers: repo.listWorkers(),
      grants: repo.listGrants(),
    }),
    options.maxSseClients !== undefined ? { maxClients: options.maxSseClients } : undefined,
  );
  const mediaStore = new MediaStore({
    signingKey: options.config.mediaSigningKey,
    mediaDir: options.config.mediaDir,
    ttlMs: options.config.mediaTtlMs,
    maxBytes: options.config.mediaMaxBytes,
    ...(options.config.mediaMaxTotalBytes !== undefined ? { maxTotalBytes: options.config.mediaMaxTotalBytes } : {}),
  });

  const tokenManager = new QqTokenManager(options.fetchImpl);
  const qqClient = new QqApiClient(tokenManager, options.fetchImpl);
  const requestMonitor = new RequestMonitor(new RequestHistory(db));
  const adapters = new AdapterRegistry(requestMonitor, repo);
  const imageHost = options.config.markdownImageHost;
  const qqAdapter = new QqAdapter(qqClient, imageHost && new MarkdownImageHost(imageHost.baseUrl, imageHost.token, options.fetchImpl));
  adapters.register(qqAdapter);
  adapters.register(new TelegramAdapter(options.fetchImpl));

  const replySigner = new ReplyTokenSigner(options.config.mediaSigningKey);
  const replyCoordinator = new ReplyCoordinator(adapters, mediaStore, options.config.publicBaseUrl, repo);
  const workerClient = new WorkerClient({
    requestMonitor,
    timeoutMs: options.config.workerTimeoutMs,
    fetchImpl: options.fetchImpl,
    nowSeconds: options.nowSeconds,
  });
  const gatewayRouter = new GatewayRouter({
    repo,
    adapters,
    mediaStore,
    requestMonitor,
    workerClient,
    replyCoordinator,
    replySigner,
    publicBaseUrl: options.config.publicBaseUrl,
  });

  const app = new Hono();
  app.use("*", async (c, next) => {
    if (!/^\/(?:webhooks|v1|media)(?:\/|$)/.test(c.req.path)) return next();
    const matchedPath = routePath(c, -1);
    const operation = `${c.req.method} ${!matchedPath || matchedPath.includes("*") ? "(unmatched)" : matchedPath}`;
    await requestMonitor.observe({ kind: "incoming", operation }, async (record) => {
      await next();
      record.httpStatus = c.res.status;
      if (record.httpStatus >= 500) record.code ??= "GATEWAY_INTERNAL_ERROR";
      c.header("x-request-id", record.requestId);
    });
  });
  const inflightBackground = new Set<Promise<void>>();
  let shuttingDown = false;

  const trackTask = (task: Promise<unknown>, onError?: (err: unknown) => void) => {
    let tracked!: Promise<void>;
    tracked = task
      .then(() => undefined, (err: unknown) => { onError?.(err); })
      .finally(() => { inflightBackground.delete(tracked); });
    inflightBackground.add(tracked);
    return tracked;
  };

  const trackAndSchedule = (task: Promise<void>) => {
    const tracked = trackTask(task, (err) => console.error("[gateway] background inbound handling failed:", err));
    if (options.scheduleBackground) {
      options.scheduleBackground(tracked);
    }
  };

  const acceptEvent = (bot: BotRecord, result: AdapterWebhookResult) => {
    acceptPlatformEvent({ repo, router: gatewayRouter, requestMonitor, schedule: trackAndSchedule }, bot, result);
  };
  const qqSockets = new Map<string, { credentials: QqCredentials; stop: () => void }>();
  const stopQqSockets = () => {
    for (const connection of qqSockets.values()) connection.stop();
    qqSockets.clear();
  };
  syncQqSockets = () => {
    if (shuttingDown) return;
    const enabledIds = new Set(repo.listBots().filter((bot) => bot.enabled && bot.platform === "qq" && bot.meta.useWebSocket).map((bot) => bot.id));
    for (const [id, connection] of qqSockets) {
      if (enabledIds.has(id)) continue;
      connection.stop();
      qqSockets.delete(id);
    }
    for (const id of enabledIds) {
      const { credentials } = repo.getBot(id)! as BotRecord & { credentials: QqCredentials };
      const previous = qqSockets.get(id);
      if (previous && previous.credentials.appId === credentials.appId && previous.credentials.clientSecret === credentials.clientSecret &&
        previous.credentials.webSocketIntents === credentials.webSocketIntents) continue;
      if (previous) {
        previous.stop();
        if (previous.credentials.clientSecret !== credentials.clientSecret) tokenManager.invalidate(previous.credentials.appId);
      }
      const stop = connectQqWebSocket({ credentials, client: qqClient, tokens: tokenManager, openSocket: options.openQqSocket,
        onDispatch: (payload, userId) => {
          const bot = repo.getBot(id);
          if (shuttingDown || !bot?.enabled) return;
          trackAndSchedule(requestMonitor.observe({ kind: "incoming", operation: "QQ WebSocket event", botId: id, platform: "qq" }, async () => {
            acceptEvent(bot, qqAdapter.handleDispatch(bot, payload, userId));
          }));
        },
        onState: (code, failed) => {
          trackAndSchedule(requestMonitor.observe({ kind: "incoming", operation: "QQ WebSocket connection", botId: id, platform: "qq" }, async (record) => {
            record.code = code;
            if (failed) record.outcome = "error";
          }));
        },
      });
      qqSockets.set(id, { credentials, stop });
    }
  };
  syncQqSockets();

  // Keep an explicit loop in drainAndDispose: tracked webhook handlers finish -> new background tasks
  // they scheduled are also drained before dispose runs.
  const drainInflight = async (deadlineMs: number) => {
    while (inflightBackground.size > 0 && Date.now() < deadlineMs) {
      await Promise.race([
        Promise.allSettled([...inflightBackground]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(1, deadlineMs - Date.now()));
          timer.unref();
        }),
      ]);
    }
  };

  app.get("/", (c) => c.redirect("/admin"));
  app.get("/health", (c) => c.json({ ok: true, timestamp: new Date().toISOString() }));
  app.use("/webhooks/*", async (c, next) => {
    if (shuttingDown) {
      requestMonitor.tag({ code: "GATEWAY_DRAINING" });
      c.header("retry-after", "10");
      return c.json({ error: "Gateway is shutting down, please retry shortly" }, 503);
    }
    await next();
  });
  app.route("/", createWebhookRoutes({
    repo,
    adapters,
    acceptEvent,
    requestMonitor,
    trackWebhookTask: (task) => {
      trackTask(task);
    },
    isShuttingDown: () => shuttingDown,
    nowSeconds: options.nowSeconds,
  }));
  app.route("/", createMediaRoutes({ mediaStore, requestMonitor }));
  app.route("/", createV1Routes({
    repo,
    adapters,
    mediaStore,
    replyCoordinator,
    replySigner,
    requestMonitor,
    publicBaseUrl: options.config.publicBaseUrl,
  }));
  app.route("/", createAdminRoutes({
    repo,
    adapters,
    workerClient,
    gatewayRouter,
    adminEvents,
    requestMonitor,
    adminSecret: options.config.adminSecret,
    publicBaseUrl: options.config.publicBaseUrl,
    allowPrivateWorkerUrls: options.config.allowPrivateWorkerUrls,
    ...(options.config.access ? { access: options.config.access } : {}),
    ...(options.accessJwks ? { accessJwks: options.accessJwks } : {}),
    ...(options.sseHeartbeatMs !== undefined ? { sseHeartbeatMs: options.sseHeartbeatMs } : {}),
  }));

  const dispose = () => {
    shuttingDown = true;
    stopQqSockets();
    adminEvents.dispose();
    replyCoordinator.dispose();
    mediaStore.dispose();
    requestMonitor.flush();
  };

  /**
   * Graceful shutdown step 1: stop accepting new inbound webhooks (returning 503 so platforms
   * retry later) while allowing already-dispatched background tasks to finish.
   */
  const beginDrain = () => {
    shuttingDown = true;
    stopQqSockets();
  };

  /** Wait for tracked in-flight background tasks up to `timeoutMs`, then dispose internal resources. */
  const drainAndDispose = async (timeoutMs = 15_000) => {
    beginDrain();
    await drainInflight(Date.now() + timeoutMs);
    dispose();
  };

  return { app, db, repo, adminEvents, mediaStore, adapters, replyCoordinator, replySigner, gatewayRouter,
    requestMonitor, dispose, beginDrain, drainAndDispose };
}

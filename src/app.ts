import { Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { QqAdapter } from "./adapters/qq.js";
import { AdapterRegistry } from "./adapters/registry.js";
import { TelegramAdapter } from "./adapters/telegram.js";
import type { JwksResolver } from "./auth/access.js";
import type { GatewayConfig } from "./config.js";
import { AdminEventHub } from "./core/admin-events.js";
import { ReplyCoordinator } from "./core/reply-coordinator.js";
import { GatewayRouter } from "./core/router.js";
import { WorkerClient } from "./core/worker-client.js";
import { openDatabase } from "./db/client.js";
import { GatewayRepository } from "./db/repositories.js";
import { MediaStore } from "./media/store.js";
import { ReplyTokenSigner } from "./protocol/signing.js";
import { QqApiClient } from "./qq/client.js";
import { QqTokenManager } from "./qq/token.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createMediaRoutes } from "./routes/media.js";
import { createV1Routes } from "./routes/v1.js";
import { createWebhookRoutes } from "./routes/webhooks.js";

interface GatewayAppOptions {
  config: GatewayConfig;
  db?: DatabaseSync;
  fetchImpl?: typeof fetch;
  scheduleBackground?: (task: Promise<void>) => void;
  nowSeconds?: () => number;
  accessJwks?: JwksResolver;
  sseHeartbeatMs?: number;
  maxSseClients?: number;
}

export function createGatewayApp(options: GatewayAppOptions) {
  const db = options.db ?? openDatabase(options.config.dbPath);
  let adminEvents: AdminEventHub | undefined;
  const repo = new GatewayRepository(db, options.config.masterKey, (reason) => {
    adminEvents?.notify(reason);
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
  });

  const tokenManager = new QqTokenManager(options.fetchImpl);
  const qqClient = new QqApiClient(tokenManager, options.fetchImpl);
  const adapters = new AdapterRegistry();
  adapters.register(new QqAdapter(qqClient));
  adapters.register(new TelegramAdapter(options.fetchImpl));

  const replySigner = new ReplyTokenSigner(options.config.mediaSigningKey);
  const replyCoordinator = new ReplyCoordinator(adapters, mediaStore, options.config.publicBaseUrl, repo);
  const workerClient = new WorkerClient({
    timeoutMs: options.config.workerTimeoutMs,
    fetchImpl: options.fetchImpl,
    nowSeconds: options.nowSeconds,
  });
  const gatewayRouter = new GatewayRouter({
    repo,
    adapters,
    mediaStore,
    workerClient,
    replyCoordinator,
    replySigner,
    publicBaseUrl: options.config.publicBaseUrl,
  });

  const app = new Hono();
  app.get("/", (c) => c.redirect("/admin"));
  app.get("/health", (c) => c.json({ ok: true, timestamp: new Date().toISOString() }));
  app.route("/", createWebhookRoutes({
    repo,
    adapters,
    router: gatewayRouter,
    scheduleBackground: options.scheduleBackground,
    nowSeconds: options.nowSeconds,
  }));
  app.route("/", createMediaRoutes({ mediaStore }));
  app.route("/", createV1Routes({
    repo,
    adapters,
    mediaStore,
    replyCoordinator,
    replySigner,
    publicBaseUrl: options.config.publicBaseUrl,
  }));
  app.route("/", createAdminRoutes({
    repo,
    adapters,
    workerClient,
    gatewayRouter,
    adminEvents,
    adminSecret: options.config.adminSecret,
    publicBaseUrl: options.config.publicBaseUrl,
    allowPrivateWorkerUrls: options.config.allowPrivateWorkerUrls,
    ...(options.config.access ? { access: options.config.access } : {}),
    ...(options.accessJwks ? { accessJwks: options.accessJwks } : {}),
    ...(options.sseHeartbeatMs !== undefined ? { sseHeartbeatMs: options.sseHeartbeatMs } : {}),
  }));

  const dispose = () => {
    adminEvents.dispose();
    replyCoordinator.dispose();
    mediaStore.dispose();
  };

  return { app, db, repo, adminEvents, mediaStore, adapters, replySigner, gatewayRouter, dispose };
}

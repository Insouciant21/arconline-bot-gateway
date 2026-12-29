import { Hono, type Context } from "hono";
import type { AdapterRegistry } from "../adapters/registry.js";
import { PlatformApiError } from "../adapters/errors.js";
import { ReplyAuthorizationRevokedError, ReplyCoordinator, ReplyLimitExceededError } from "../core/reply-coordinator.js";
import type { RequestMonitor } from "../core/request-monitor.js";
import { sha256Hex, type GatewayRepository, type WorkerRecord } from "../db/repositories.js";
import { MediaStore, MediaTooLargeError, UnsupportedMediaTypeError } from "../media/store.js";
import type { ReplyTokenSigner } from "../protocol/signing.js";
import { VALID_SCENES, validateOutboundMessage, type Scene } from "../protocol/types.js";

const VALID_IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

interface V1RoutesDeps {
  repo: GatewayRepository;
  adapters: AdapterRegistry;
  mediaStore: MediaStore;
  replyCoordinator: ReplyCoordinator;
  replySigner: ReplyTokenSigner;
  requestMonitor: RequestMonitor;
  publicBaseUrl: string | null;
}

type V1Variables = {
  worker: WorkerRecord;
};

interface StoredIdempotencyRecord<T> {
  requestHash: string;
  response: T;
  status?: number;
}

function platformErrorResponse(c: Context, error: PlatformApiError) {
  return c.json(error.toApiBody(), error.httpStatus);
}

export function createV1Routes(deps: V1RoutesDeps) {
  const router = new Hono<{ Variables: V1Variables }>();
  const inFlight = new Map<string, { requestHash: string; promise: Promise<unknown> }>();

  router.use("/v1/*", async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim() ?? "";
    if (!token) {
      return c.json({ error: "Missing worker bearer token", code: "UNAUTHORIZED" }, 401);
    }
    const worker = deps.repo.getWorkerByApiToken(token);
    if (!worker || !worker.enabled) {
      return c.json({ error: "Invalid or disabled worker token", code: "UNAUTHORIZED" }, 401);
    }
    c.set("worker", worker);
    deps.requestMonitor.tag({ workerId: worker.id });
    await next();
  });

  async function withIdempotency<T>(
    c: Context<{ Variables: V1Variables }>,
    worker: WorkerRecord,
    fingerprint: unknown,
    fn: () => Promise<T>,
  ): Promise<{ cached: boolean; value: T } | Response> {
    const rawKey = c.req.header("idempotency-key")?.trim();
    if (!rawKey) {
      return { cached: false, value: await fn() };
    }
    if (!VALID_IDEMPOTENCY_KEY.test(rawKey)) {
      return c.json({ error: "Invalid Idempotency-Key header", code: "INVALID_IDEMPOTENCY_KEY" }, 400);
    }
    const requestHash = sha256Hex(JSON.stringify(fingerprint));
    const saved = deps.repo.getOutboundIdempotency<StoredIdempotencyRecord<T> | T>(worker.id, rawKey);
    if (saved) {
      if (typeof saved === "object" && saved !== null && "requestHash" in saved && "response" in saved) {
        const rec = saved as StoredIdempotencyRecord<T>;
        if (rec.requestHash !== requestHash) {
          return c.json(
            { error: "Idempotency-Key was already used with a different operation or payload", code: "IDEMPOTENCY_CONFLICT" },
            409,
          );
        }
        if (rec.status !== undefined && rec.status !== 200) {
          return c.json(rec.response as Record<string, unknown>, rec.status as 502);
        }
        return { cached: true, value: rec.response };
      }
      return { cached: true, value: saved as T };
    }
    const inflightKey = `${worker.id}:${rawKey}`;
    const existing = inFlight.get(inflightKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        return c.json(
          { error: "Idempotency-Key is currently in flight with a different operation or payload", code: "IDEMPOTENCY_CONFLICT" },
          409,
        );
      }
      const value = await existing.promise as T;
      return { cached: true, value };
    }
    const pending = fn().then((value) => {
      deps.repo.saveOutboundIdempotency(worker.id, rawKey, { requestHash, response: value } satisfies StoredIdempotencyRecord<T>);
      return value;
    }).finally(() => {
      inFlight.delete(inflightKey);
    });
    inFlight.set(inflightKey, { requestHash, promise: pending });
    return { cached: false, value: await pending };
  }

  // List only bots visible to this worker (Magpie-style visibility view).
  router.get("/v1/bots", (c) => {
    const worker = c.get("worker");
    const grants = deps.repo.listGrantsForWorker(worker.id);
    const bots = grants
      .filter((grant) => grant.enabled)
      .map((grant) => {
        const bot = deps.repo.getBot(grant.botId);
        if (!bot || !bot.enabled) return null;
        return {
          id: bot.id,
          platform: bot.platform,
          label: bot.label,
          inboundMode: grant.inboundMode,
          allowedScenes: grant.allowedScenes,
          allowProactive: grant.allowProactive,
          proactiveScenes: grant.allowProactive ? grant.proactiveScenes : [],
        };
      })
      .filter(Boolean);
    return c.json({ bots });
  });

  // Stream ephemeral media binary (e.g. PNG/WebP from Worker R2) for subsequent replies or pushes.
  router.post("/v1/media", async (c) => {
    const worker = c.get("worker");
    const contentType = c.req.header("content-type") ?? "";
    const fileName = c.req.header("x-file-name") ?? null;
    const body = c.req.raw.body;
    if (!body) {
      return c.json({ error: "Empty media body", code: "EMPTY_MEDIA" }, 400);
    }
    try {
      const stored = await deps.mediaStore.putStream({
        workerId: worker.id,
        contentType,
        stream: body,
        fileName,
      });
      return c.json({
        mediaId: stored.mediaId,
        contentType: stored.contentType,
        size: stored.size,
        expiresAt: new Date(stored.expiresAt).toISOString(),
      }, 201);
    } catch (error) {
      if (error instanceof UnsupportedMediaTypeError) {
        return c.json({ error: error.message, code: "UNSUPPORTED_MEDIA_TYPE" }, 415);
      }
      if (error instanceof MediaTooLargeError) {
        return c.json({ error: error.message, code: "MEDIA_TOO_LARGE" }, 413);
      }
      return c.json({ error: error instanceof Error ? error.message : "Media upload failed", code: "MEDIA_INVALID" }, 400);
    }
  });

  // Async passive reply callback bound to a signed short-lived replyToken.
  router.post("/v1/replies", async (c) => {
    const worker = c.get("worker");
    let body: { replyToken?: unknown; message?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON", code: "INVALID_JSON" }, 400);
    }
    const token = typeof body.replyToken === "string" ? body.replyToken.trim() : "";
    const payload = token ? deps.replySigner.verify(token) : null;
    if (!payload) {
      return c.json({ error: "Invalid or expired replyToken", code: "INVALID_REPLY_TOKEN" }, 401);
    }
    if (payload.workerId !== worker.id) {
      return c.json({ error: "replyToken does not belong to this worker", code: "FORBIDDEN" }, 403);
    }

    const message = validateOutboundMessage(body.message);
    if (!message) {
      return c.json({ error: "Invalid outbound message payload", code: "INVALID_MESSAGE" }, 400);
    }

    const bot = deps.repo.getBot(payload.botId);
    if (!bot || !bot.enabled || bot.platform !== payload.platform) {
      return c.json({ error: "Target bot is unavailable", code: "BOT_UNAVAILABLE" }, 404);
    }
    deps.requestMonitor.tag({ botId: bot.id, platform: bot.platform });

    const grant = deps.repo.getGrant(bot.id, worker.id);
    if (!grant || !grant.enabled) {
      return c.json({ error: "Worker grant for this bot was revoked", code: "GRANT_REVOKED" }, 403);
    }
    if (!grant.allowedScenes.includes(payload.scene) || grant.inboundMode === "disabled") {
      return c.json({ error: `Reply scene "${payload.scene}" is no longer permitted by grant`, code: "SCENE_FORBIDDEN" }, 403);
    }

    try {
      const outcome = await withIdempotency(
        c,
        worker,
        { op: "reply", sessionId: payload.sessionId, message },
        async () => {
          const sent = await deps.replyCoordinator.sendReply(bot, payload, message);
          return {
            ok: true,
            seq: sent.seq,
            ...(sent.result.messageId ? { messageId: sent.result.messageId } : {}),
            ...(sent.result.messageIds ? { messageIds: sent.result.messageIds } : {}),
            ...(sent.result.fallbackUsed ? { fallbackUsed: true } : {}),
            ...(sent.result.partial ? { partial: true } : {}),
          };
        },
      );
      if (outcome instanceof Response) return outcome;
      return c.json(outcome.value, 200);
    } catch (error) {
      if (error instanceof ReplyLimitExceededError) {
        return c.json({ error: error.message, code: "REPLY_LIMIT_EXCEEDED" }, 429);
      }
      if (error instanceof ReplyAuthorizationRevokedError) {
        return c.json({ error: error.message, code: "SCENE_FORBIDDEN" }, 403);
      }
      if (error instanceof PlatformApiError) {
        // Unknown-delivery failures (timeout/5xx/async review) are recorded under the
        // Idempotency-Key so a client retry cannot cause a duplicate message on the platform.
        const idempotencyKey = c.req.header("idempotency-key")?.trim();
        if (idempotencyKey && VALID_IDEMPOTENCY_KEY.test(idempotencyKey) && error.deliveryState === "unknown") {
          const body = error.toApiBody();
          deps.repo.saveOutboundIdempotency(
            worker.id,
            idempotencyKey,
            { requestHash: sha256Hex(JSON.stringify({ op: "reply", sessionId: payload.sessionId, message })), response: body, status: error.httpStatus } satisfies StoredIdempotencyRecord<unknown>,
          );
        }
        return platformErrorResponse(c, error);
      }
      const msg = error instanceof Error ? error.message : "Message could not be prepared for delivery";
      return c.json({ error: msg, code: "DELIVERY_FAILED", retryable: false, deliveryState: "rejected" }, 422);
    }
  });

  // Proactive outbound push via an authorized bot.
  router.post("/v1/bots/:botId/messages", async (c) => {
    const worker = c.get("worker");
    const botId = c.req.param("botId");
    const bot = deps.repo.getBot(botId);
    if (!bot || !bot.enabled) {
      return c.json({ error: "Bot not found or disabled", code: "BOT_NOT_FOUND" }, 404);
    }
    deps.requestMonitor.tag({ botId: bot.id, platform: bot.platform });
    const grant = deps.repo.getGrant(bot.id, worker.id);
    if (!grant || !grant.enabled || !grant.allowProactive) {
      return c.json({ error: "Worker is not authorized for proactive messages on this bot", code: "FORBIDDEN" }, 403);
    }

    let body: { scene?: unknown; targetId?: unknown; threadId?: unknown; message?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON", code: "INVALID_JSON" }, 400);
    }
    const scene = typeof body.scene === "string" && VALID_SCENES.has(body.scene as Scene)
      ? body.scene as Scene
      : null;
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    const message = validateOutboundMessage(body.message);
    if (!scene || !targetId || !message) {
      return c.json({ error: "Invalid scene, targetId, or message", code: "INVALID_PAYLOAD" }, 400);
    }
    if (!grant.proactiveScenes.includes(scene)) {
      return c.json({ error: `Proactive push to scene "${scene}" is not permitted`, code: "SCENE_FORBIDDEN" }, 403);
    }
    let threadId: number | undefined;
    if (body.threadId !== undefined) {
      if (typeof body.threadId !== "number" || !Number.isSafeInteger(body.threadId) || body.threadId <= 0 || bot.platform !== "telegram") {
        return c.json({ error: "threadId must be a positive integer on Telegram bots", code: "INVALID_PAYLOAD" }, 400);
      }
      threadId = body.threadId;
    }
    if (message.type === "text" && message.isWakeup && (bot.platform !== "qq" || scene !== "c2c")) {
      return c.json(
        { error: "`isWakeup` recall is only supported for QQ C2C proactive messages", code: "INVALID_PAYLOAD" },
        400,
      );
    }

    try {
      const outcome = await withIdempotency(
        c,
        worker,
        { op: "proactive", botId: bot.id, scene, targetId, threadId, message },
        async () => {
          const sent = await deps.adapters.sendMessage(
            bot,
            { scene, conversationId: targetId, ...(threadId !== undefined ? { threadId } : {}) },
            message,
            {
              workerId: worker.id,
              publicBaseUrl: deps.publicBaseUrl,
              mediaStore: deps.mediaStore,
            },
          );
          return {
            ok: true,
            ...(sent.messageId ? { messageId: sent.messageId } : {}),
            ...(sent.messageIds ? { messageIds: sent.messageIds } : {}),
            ...(sent.fallbackUsed ? { fallbackUsed: true } : {}),
            ...(sent.partial ? { partial: true } : {}),
          };
        },
      );
      if (outcome instanceof Response) return outcome;
      return c.json(outcome.value, 200);
    } catch (error) {
      if (error instanceof PlatformApiError) {
        const idempotencyKey = c.req.header("idempotency-key")?.trim();
        if (idempotencyKey && VALID_IDEMPOTENCY_KEY.test(idempotencyKey) && error.deliveryState === "unknown") {
          const body = error.toApiBody();
          deps.repo.saveOutboundIdempotency(
            worker.id,
            idempotencyKey,
            { requestHash: sha256Hex(JSON.stringify({ op: "proactive", botId: bot.id, scene, targetId, threadId, message })), response: body, status: error.httpStatus } satisfies StoredIdempotencyRecord<unknown>,
          );
        }
        return platformErrorResponse(c, error);
      }
      const msg = error instanceof Error ? error.message : "Message could not be prepared for delivery";
      return c.json({ error: msg, code: "DELIVERY_FAILED", retryable: false, deliveryState: "rejected" }, 422);
    }
  });

  return router;
}

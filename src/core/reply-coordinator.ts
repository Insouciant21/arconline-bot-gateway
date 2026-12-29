import type { AdapterRegistry } from "../adapters/registry.js";
import type { AdapterSendResult } from "../adapters/types.js";
import type { BotRecord, GatewayRepository } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { OutboundMessage, ReplyTokenPayload } from "../protocol/types.js";

interface ReplySession {
  sessionId: string;
  maxMessages: number;
  sentCount: number;
  hasRealReply: boolean;
  expiresAt: number;
  chain: Promise<void>;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

export class ReplyLimitExceededError extends Error {
  constructor(maxMessages: number) {
    super(`Reply message limit exceeded (max ${maxMessages})`);
    this.name = "ReplyLimitExceededError";
  }
}

export class ReplyAuthorizationRevokedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ReplyAuthorizationRevokedError";
  }
}

export class ReplyCoordinator {
  private readonly sessions = new Map<string, ReplySession>();

  constructor(
    private readonly adapters: AdapterRegistry,
    private readonly mediaStore: MediaStore,
    private readonly publicBaseUrl: string | null,
    private readonly repo?: GatewayRepository,
  ) {}

  ensureSession(payload: Pick<ReplyTokenPayload, "sessionId" | "maxMessages" | "exp">): ReplySession {
    const existing = this.sessions.get(payload.sessionId);
    if (existing) return existing;
    const ttlMs = Math.max(1_000, payload.exp - Date.now() + 60_000);
    const session: ReplySession = {
      sessionId: payload.sessionId,
      maxMessages: payload.maxMessages,
      sentCount: 0,
      hasRealReply: false,
      expiresAt: payload.exp,
      chain: Promise.resolve(),
      pendingTimer: null,
      cleanupTimer: null,
    };
    session.cleanupTimer = setTimeout(() => {
      if (session.pendingTimer) clearTimeout(session.pendingTimer);
      this.sessions.delete(payload.sessionId);
    }, ttlMs);
    session.cleanupTimer.unref();
    this.sessions.set(payload.sessionId, session);
    return session;
  }

  schedulePendingNotice(
    bot: BotRecord,
    payload: ReplyTokenPayload,
    delayMs: number,
    message: OutboundMessage,
  ): void {
    const session = this.ensureSession(payload);
    if (session.hasRealReply || session.pendingTimer) return;

    session.pendingTimer = setTimeout(() => {
      session.pendingTimer = null;
      if (session.hasRealReply) return;
      void this.enqueueSend(session, bot, payload, message, true).catch((error) => {
        console.warn("[gateway] pending notice failed:", error);
      });
    }, delayMs);
    session.pendingTimer.unref();
  }

  sendReply(
    bot: BotRecord,
    payload: ReplyTokenPayload,
    message: OutboundMessage,
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const session = this.ensureSession(payload);
    session.hasRealReply = true;
    if (session.pendingTimer) {
      clearTimeout(session.pendingTimer);
      session.pendingTimer = null;
    }
    return this.enqueueSend(session, bot, payload, message, false);
  }

  hasReplied(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.hasRealReply === true;
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.pendingTimer) clearTimeout(session.pendingTimer);
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    }
    this.sessions.clear();
  }

  private enqueueSend(
    session: ReplySession,
    bot: BotRecord,
    payload: ReplyTokenPayload,
    message: OutboundMessage,
    isNotice: boolean,
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const run = async (): Promise<{ seq: number; result: AdapterSendResult }> => {
      if (isNotice && session.hasRealReply) {
        return { seq: session.sentCount, result: {} };
      }
      if (this.repo) {
        const freshBot = this.repo.getBot(bot.id);
        const grant = this.repo.getGrant(bot.id, payload.workerId);
        if (!freshBot || !freshBot.enabled || !grant || !grant.enabled) {
          throw new ReplyAuthorizationRevokedError("Grant or bot for this reply is no longer enabled");
        }
        if (!grant.allowedScenes.includes(payload.scene) || grant.inboundMode === "disabled") {
          throw new ReplyAuthorizationRevokedError(`Reply to scene "${payload.scene}" is no longer permitted by grant`);
        }
      }
      if (session.sentCount >= session.maxMessages) {
        throw new ReplyLimitExceededError(session.maxMessages);
      }
      const seq = session.sentCount + 1;
      const adapter = this.adapters.get(bot.platform);
      const result = await adapter.sendMessage(
        bot,
        {
          scene: payload.scene,
          conversationId: payload.conversationId,
          replyToMessageId: payload.replyToMessageId,
          msgSeq: seq,
        },
        message,
        {
          workerId: payload.workerId,
          publicBaseUrl: this.publicBaseUrl,
          mediaStore: this.mediaStore,
        },
      );
      session.sentCount = seq;
      return { seq, result };
    };

    const next = session.chain.then(run, run);
    session.chain = next.then(() => undefined, () => undefined);
    return next;
  }
}

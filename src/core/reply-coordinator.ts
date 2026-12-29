import type { AdapterRegistry } from "../adapters/registry.js";
import type { AdapterSendResult } from "../adapters/types.js";
import type { BotRecord, GatewayRepository } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { OutboundMessage, ReplyTokenPayload } from "../protocol/types.js";

interface ReplySession {
  sessionId: string;
  maxMessages: number;
  sentCount: number;
  pendingRealReplies: number;
  hasDeliveredReply: boolean;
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

    let restoredCount = 0;
    let maxMessages = payload.maxMessages;
    if (this.repo) {
      const stored = this.repo.getReplySessionState(payload.sessionId);
      if (stored) {
        restoredCount = stored.sentCount;
        maxMessages = Math.max(payload.maxMessages, stored.maxMessages);
      }
    }

    const ttlMs = Math.max(1_000, payload.exp - Date.now() + 60_000);
    const session: ReplySession = {
      sessionId: payload.sessionId,
      maxMessages,
      sentCount: restoredCount,
      pendingRealReplies: 0,
      hasDeliveredReply: restoredCount > 0,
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
    if (session.hasDeliveredReply || session.pendingRealReplies > 0 || session.pendingTimer) return;

    session.pendingTimer = setTimeout(() => {
      session.pendingTimer = null;
      if (session.hasDeliveredReply || session.pendingRealReplies > 0) return;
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
    session.pendingRealReplies += 1;
    if (session.pendingTimer) {
      clearTimeout(session.pendingTimer);
      session.pendingTimer = null;
    }
    const promise = this.enqueueSend(session, bot, payload, message, false);
    // Roll back the in-flight marker once the send settles (success or failure) so a
    // failed attempt does not permanently block pendingNotice or error reporting.
    void promise.then(
      () => {
        session.hasDeliveredReply = true;
        session.pendingRealReplies = Math.max(0, session.pendingRealReplies - 1);
      },
      () => {
        session.pendingRealReplies = Math.max(0, session.pendingRealReplies - 1);
      },
    );
    return promise;
  }

  hasReplied(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.hasDeliveredReply === true;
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
      if (isNotice && (session.hasDeliveredReply || session.pendingRealReplies > 0)) {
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
      this.repo?.recordReplySessionSent(session.sessionId, seq, session.maxMessages, session.expiresAt);
      return { seq, result };
    };

    const next = session.chain.then(run, run);
    session.chain = next.then(() => undefined, () => undefined);
    return next;
  }
}

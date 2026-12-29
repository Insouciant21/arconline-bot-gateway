import type { AdapterRegistry } from "../adapters/registry.js";
import { PlatformApiError } from "../adapters/errors.js";
import type { AdapterSendResult } from "../adapters/types.js";
import type { BotRecord, GatewayRepository } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { OutboundMessage, ReplyTokenPayload } from "../protocol/types.js";

interface NoticeState {
  dueAt: number;
  message: OutboundMessage;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ReplySession {
  sessionId: string;
  maxMessages: number;
  /** Next seq to allocate is `sentCount + 1`. Advanced on confirmed send OR when a request plausibly
   *  reached the platform (timeout / 5xx / 201-202 async audit) so (msg_id, msg_seq) is never reused. */
  sentCount: number;
  /** Real replies currently in flight (counted synchronously at enqueue, decremented inside chain). */
  pendingRealReplies: number;
  /** A real reply from the worker was confirmed delivered. */
  hasDeliveredReply: boolean;
  /** A real reply attempt ended with unconfirmed delivery or rate-limiting — suppress extra failure notices. */
  hasUnconfirmedRealAttempt: boolean;
  expiresAt: number;
  chain: Promise<void>;
  pendingNotice: NoticeState | null;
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

/** Did this failure leave delivery state uncertain or transiently throttled (suppress failure notices)? */
function isUncertainOrThrottled(error: unknown): boolean {
  if (!(error instanceof PlatformApiError)) return false;
  return error.deliveryState === "unknown" || error.retryable;
}

/** Could this failure have consumed the platform's per-msg_id seq slot despite throwing?
 *  - Network timeout / connection reset (`status` undefined, `deliveryState === "unknown"`): yes.
 *  - HTTP 5xx / QQ 5xxxxxxx: yes.
 *  - HTTP 201 / 202 async acceptance: yes (QQ explicitly holds msg_seq for review).
 *  - HTTP 4xx / 429 (`rejected`): no — platform refused before processing.
 */
function mayHaveConsumedSeq(error: unknown): boolean {
  if (!(error instanceof PlatformApiError)) return false;
  if (error.deliveryState !== "unknown") return false;
  if (error.status === undefined) return true;
  return error.status === 201 || error.status === 202 || error.status >= 500;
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
    let restoredDelivered = false;
    let maxMessages = payload.maxMessages;
    if (this.repo) {
      const stored = this.repo.getReplySessionState(payload.sessionId);
      if (stored) {
        restoredCount = stored.sentCount;
        restoredDelivered = stored.hasDelivered;
        maxMessages = Math.max(payload.maxMessages, stored.maxMessages);
      }
    }

    const ttlMs = Math.max(1_000, payload.exp - Date.now() + 60_000);
    const session: ReplySession = {
      sessionId: payload.sessionId,
      maxMessages,
      sentCount: restoredCount,
      pendingRealReplies: 0,
      hasDeliveredReply: restoredDelivered,
      hasUnconfirmedRealAttempt: false,
      expiresAt: payload.exp,
      chain: Promise.resolve(),
      pendingNotice: null,
      cleanupTimer: null,
    };
    session.cleanupTimer = setTimeout(() => {
      if (session.pendingNotice?.timer) clearTimeout(session.pendingNotice.timer);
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
    if (session.hasDeliveredReply || session.pendingNotice) return;

    const notice: NoticeState = {
      dueAt: Date.now() + Math.max(0, delayMs),
      message,
      timer: null,
    };
    session.pendingNotice = notice;
    this.armPendingNoticeTimer(session, bot, payload, notice);
  }

  private armPendingNoticeTimer(
    session: ReplySession,
    bot: BotRecord,
    payload: ReplyTokenPayload,
    notice: NoticeState,
  ): void {
    const delayMs = Math.max(0, notice.dueAt - Date.now());
    notice.timer = setTimeout(() => {
      notice.timer = null;
      if (session.pendingNotice !== notice) return;
      if (session.hasDeliveredReply) {
        session.pendingNotice = null;
        return;
      }
      void this.enqueueSend(session, bot, payload, notice.message, "pendingNotice")
        .then((outcome) => {
          if (session.pendingNotice !== notice) return;
          if (outcome.result.noticeSkipped && session.pendingRealReplies > 0 && !session.hasDeliveredReply && session.expiresAt > Date.now()) {
            // A real reply is still in flight ahead of us — check again once it should have settled.
            notice.dueAt = Date.now() + 2_000;
            this.armPendingNoticeTimer(session, bot, payload, notice);
          } else {
            session.pendingNotice = null;
          }
        })
        .catch((error) => {
          if (session.pendingNotice === notice) session.pendingNotice = null;
          console.warn("[gateway] pending notice failed:", error);
        });
    }, delayMs);
    notice.timer.unref();
  }

  sendReply(
    bot: BotRecord,
    payload: ReplyTokenPayload,
    message: OutboundMessage,
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const session = this.ensureSession(payload);
    session.pendingRealReplies += 1;
    // Pause any pending notice while a real reply is being attempted; restore it below if the
    // real reply is definitively rejected and nothing else reached the user.
    const savedNotice = session.pendingNotice;
    if (savedNotice) {
      if (savedNotice.timer) clearTimeout(savedNotice.timer);
      savedNotice.timer = null;
      session.pendingNotice = null;
    }

    return this.enqueueSend(session, bot, payload, message, "realReply").catch(
      (error: unknown) => {
        if (
          savedNotice &&
          !session.hasDeliveredReply &&
          !session.hasUnconfirmedRealAttempt &&
          session.pendingRealReplies === 0 &&
          session.expiresAt > Date.now() &&
          session.sentCount < session.maxMessages
        ) {
          this.restoreNotice(session, bot, payload, savedNotice);
        }
        throw error;
      },
    );
  }

  private restoreNotice(
    session: ReplySession,
    bot: BotRecord,
    payload: ReplyTokenPayload,
    notice: NoticeState,
  ): void {
    notice.dueAt = Math.max(Date.now() + 100, notice.dueAt);
    session.pendingNotice = notice;
    this.armPendingNoticeTimer(session, bot, payload, notice);
  }

  /**
   * Enqueue a C2C failure notice onto the session's serial send queue.
   * The decision to actually send is made inside the queue at execution time, after all earlier
   * real-reply sends have settled — never from a stale `hasReplied()` read outside the queue.
   */
  enqueueFailureNotice(
    bot: BotRecord,
    payload: ReplyTokenPayload,
    message: OutboundMessage,
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const session = this.ensureSession(payload);
    return this.enqueueSend(session, bot, payload, message, "failureNotice");
  }

  hasReplied(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.hasDeliveredReply === true;
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.pendingNotice?.timer) clearTimeout(session.pendingNotice.timer);
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    }
    this.sessions.clear();
  }

  private enqueueSend(
    session: ReplySession,
    bot: BotRecord,
    payload: ReplyTokenPayload,
    message: OutboundMessage,
    kind: "realReply" | "pendingNotice" | "failureNotice",
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const run = async (): Promise<{ seq: number; result: AdapterSendResult }> => {
      try {
        if (kind === "pendingNotice" || kind === "failureNotice") {
          const skipPending = kind === "pendingNotice" && (session.hasUnconfirmedRealAttempt || session.pendingRealReplies > 0);
          const skipFailure = kind === "failureNotice" && (session.hasUnconfirmedRealAttempt || session.pendingRealReplies > 0);
          if (
            session.hasDeliveredReply ||
            skipPending ||
            skipFailure ||
            (kind === "failureNotice" && session.sentCount >= session.maxMessages)
          ) {
            return { seq: session.sentCount, result: { noticeSkipped: true } };
          }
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
        try {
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
          if (kind === "realReply") session.hasDeliveredReply = true;
          this.repo?.recordReplySessionSent(session.sessionId, seq, session.maxMessages, session.expiresAt, session.hasDeliveredReply);
          return { seq, result };
        } catch (error) {
          // Reserve msg_seq whenever the request may have reached QQ's async pipeline / timed out after send,
          // so a later reply never reuses (msg_id, msg_seq) for different content. Never set hasDeliveredReply here.
          if (mayHaveConsumedSeq(error)) {
            session.sentCount = seq;
            this.repo?.recordReplySessionSent(session.sessionId, seq, session.maxMessages, session.expiresAt, session.hasDeliveredReply);
          }
          if (kind === "realReply" && isUncertainOrThrottled(error)) {
            session.hasUnconfirmedRealAttempt = true;
          }
          throw error;
        }
      } finally {
        if (kind === "realReply") {
          session.pendingRealReplies = Math.max(0, session.pendingRealReplies - 1);
        }
      }
    };

    const next = session.chain.then(run, run);
    session.chain = next.then(() => undefined, () => undefined);
    return next;
  }
}

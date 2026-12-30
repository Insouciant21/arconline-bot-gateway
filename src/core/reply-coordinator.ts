import { AsyncLocalStorage } from "node:async_hooks";
import type { AdapterRegistry } from "../adapters/registry.js";
import { PlatformApiError, unsupportedMediaGroupError } from "../adapters/errors.js";
import type { AdapterSendResult } from "../adapters/types.js";
import type { BotRecord, GatewayRepository } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import { replyMessageCount, type OutboundMessage, type ReplyTokenPayload } from "../protocol/types.js";

interface NoticeState {
  fire: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  /** True while a fire task for this notice is queued on session.chain or executing. */
  queued: boolean;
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
 *  Every send-stage failure with `deliveryState === "unknown"` may have reached QQ's pipeline —
 *  including HTTP 200 headers followed by body disconnect (`status=200`), empty/invalid JSON 200 or 204
 *  (`status=200`/`204`, missing `id`), HTTP 5xx, and 201/202 async review. (`/files` upload failures
 *  are already classified `rejected`, so an `unknown` here is always from a message-send attempt.)
 */
function mayHaveConsumedSeq(error: unknown): boolean {
  return error instanceof PlatformApiError && error.deliveryState === "unknown";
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
      timer: null,
      queued: false,
      // A failed callback can re-arm the timer. The notice still belongs to the original routing span.
      fire: AsyncLocalStorage.bind(() => {
        notice.timer = null;
        if (session.pendingNotice !== notice || notice.queued) return;
        notice.queued = true;
        void this.enqueueSend(session, bot, payload, message, "pendingNotice", notice)
          .catch((error) => {
            this.clearPausedNotice(session, notice);
            console.warn("[gateway] pending notice failed:", error);
          });
      }),
    };
    session.pendingNotice = notice;
    this.armPendingNoticeTimer(notice, delayMs);
  }

  private clearPausedNotice(session: ReplySession, notice: NoticeState): void {
    if (session.pendingNotice === notice) {
      if (notice.timer) clearTimeout(notice.timer);
      notice.timer = null;
      session.pendingNotice = null;
    }
  }

  private armPendingNoticeTimer(notice: NoticeState, delayMs: number): void {
    if (notice.timer) clearTimeout(notice.timer);
    notice.timer = setTimeout(notice.fire, Math.max(0, delayMs));
    notice.timer.unref();
  }

  sendReply(
    bot: BotRecord,
    payload: ReplyTokenPayload,
    message: OutboundMessage,
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const session = this.ensureSession(payload);
    session.pendingRealReplies += 1;
    // Pause (but do not drop) a pending notice while real replies are in flight. It stays in
    // session.pendingNotice; the last settling realReply re-arms it inside session.chain's finally
    // iff nothing was delivered and no attempt ended with unknown/throttled state.
    const notice = session.pendingNotice;
    if (notice?.timer) {
      clearTimeout(notice.timer);
      notice.timer = null;
    }
    return this.enqueueSend(session, bot, payload, message, "realReply");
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
    noticeRef?: NoticeState,
  ): Promise<{ seq: number; result: AdapterSendResult }> {
    const run = async (): Promise<{ seq: number; result: AdapterSendResult }> => {
      try {
        if (kind === "pendingNotice" || kind === "failureNotice") {
          const skipPending = kind === "pendingNotice" &&
            (session.hasUnconfirmedRealAttempt || session.pendingRealReplies > 0);
          const skipFailure = kind === "failureNotice" && (session.hasUnconfirmedRealAttempt || session.pendingRealReplies > 0);
          if (
            session.hasDeliveredReply ||
            skipPending ||
            skipFailure ||
            (kind === "failureNotice" && session.sentCount >= session.maxMessages)
          ) {
            return { seq: session.sentCount, result: { noticeSkipped: true } };
          }
          // Actually delivering this notice now: detach it from recoverable state BEFORE awaiting
          // adapter.sendMessage so an in-flight notice is never saved and replayed by a later failed reply.
          if (noticeRef) this.clearPausedNotice(session, noticeRef);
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
        if (bot.platform === "qq" && message.type === "mediaGroup") {
          throw unsupportedMediaGroupError(bot.platform);
        }
        const sentCount = session.sentCount + replyMessageCount(message);
        if (sentCount > session.maxMessages) {
          throw new ReplyLimitExceededError(session.maxMessages);
        }
        const seq = session.sentCount + 1;
        try {
          const result = await this.adapters.sendMessage(
            bot,
            {
              scene: payload.scene,
              conversationId: payload.conversationId,
              replyToMessageId: payload.replyToMessageId,
              msgSeq: seq,
              ...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
            },
            message,
            {
              workerId: payload.workerId,
              publicBaseUrl: this.publicBaseUrl,
              mediaStore: this.mediaStore,
            },
          );
          session.sentCount = sentCount;
          if (kind === "realReply") session.hasDeliveredReply = true;
          this.repo?.recordReplySessionSent(session.sessionId, sentCount, session.maxMessages, session.expiresAt, session.hasDeliveredReply);
          return { seq, result };
        } catch (error) {
          // Reserve msg_seq whenever delivery is unknown (request may have reached QQ, including
          // HTTP 200 mid-body disconnect / empty body / 201-202 async review / 5xx), so a later reply
          // never reuses (msg_id, msg_seq). Never mark hasDeliveredReply here.
          if (mayHaveConsumedSeq(error)) {
            session.sentCount = sentCount;
            this.repo?.recordReplySessionSent(session.sessionId, sentCount, session.maxMessages, session.expiresAt, session.hasDeliveredReply);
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
        if (kind === "realReply" || kind === "pendingNotice") {
          if (kind === "pendingNotice" && noticeRef) noticeRef.queued = false;
          // Runs inside session.chain after decrementing pendingRealReplies: when N concurrent replies
          // are all rejected, exactly the last one re-arms the notice (previously detached or paused).
          const notice = session.pendingNotice;
          if (notice) {
            if (session.hasDeliveredReply || session.hasUnconfirmedRealAttempt || session.sentCount >= session.maxMessages || session.expiresAt <= Date.now()) {
              this.clearPausedNotice(session, notice);
            } else if (session.pendingRealReplies === 0 && !notice.queued && !notice.timer) {
              this.armPendingNoticeTimer(notice, 100);
            }
          }
        }
      }
    };

    const next = session.chain.then(run, run);
    session.chain = next.then(() => undefined, () => undefined);
    return next;
  }
}

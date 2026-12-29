import type { Platform } from "../protocol/types.js";

/**
 * `rejected`: Platform explicitly refused the message before delivery (safe to know it was NOT sent).
 * `unknown`: The request may have reached the platform (network timeout / 5xx / async review state)
 *            and delivery cannot be confirmed. Callers must NOT blindly resend.
 */
export type DeliveryState = "rejected" | "unknown";

export interface PlatformApiErrorOptions {
  platform: Platform;
  message: string;
  status?: number;
  platformCode?: number | string;
  retryable: boolean;
  deliveryState: DeliveryState;
  retryAfterSeconds?: number;
  migrateToChatId?: number;
  traceId?: string;
  cause?: unknown;
}

export class PlatformApiError extends Error {
  readonly platform: Platform;
  readonly status?: number;
  readonly platformCode?: number | string;
  readonly retryable: boolean;
  readonly deliveryState: DeliveryState;
  readonly retryAfterSeconds?: number;
  readonly migrateToChatId?: number;
  readonly traceId?: string;

  constructor(options: PlatformApiErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PlatformApiError";
    this.platform = options.platform;
    if (options.status !== undefined) this.status = options.status;
    if (options.platformCode !== undefined) this.platformCode = options.platformCode;
    this.retryable = options.retryable;
    this.deliveryState = options.deliveryState;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.migrateToChatId !== undefined) this.migrateToChatId = options.migrateToChatId;
    if (options.traceId !== undefined) this.traceId = options.traceId;
  }

  toApiBody(): {
    ok: false;
    code: string;
    error: string;
    platform: Platform;
    retryable: boolean;
    deliveryState: DeliveryState;
    platformCode?: number | string;
    retryAfter?: number;
    migrateToChatId?: number;
    traceId?: string;
  } {
    const code = this.retryable
      ? "DELIVERY_RETRYABLE"
      : this.deliveryState === "unknown"
        ? "DELIVERY_UNKNOWN"
        : "DELIVERY_REJECTED";
    return {
      ok: false,
      code,
      error: this.message,
      platform: this.platform,
      retryable: this.retryable,
      deliveryState: this.deliveryState,
      ...(this.platformCode !== undefined ? { platformCode: this.platformCode } : {}),
      ...(this.retryAfterSeconds !== undefined ? { retryAfter: this.retryAfterSeconds } : {}),
      ...(this.migrateToChatId !== undefined ? { migrateToChatId: this.migrateToChatId } : {}),
      ...(this.traceId ? { traceId: this.traceId } : {}),
    };
  }

  get httpStatus(): 422 | 502 | 503 {
    if (this.retryable) return 503;
    if (this.deliveryState === "unknown") return 502;
    return 422;
  }
}

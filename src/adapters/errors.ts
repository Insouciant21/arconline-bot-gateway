import type { Platform } from "../protocol/types.js";

/**
 * Contract invariant:
 * - `deliveryState === "rejected"` + `retryable: true`  -> HTTP 503 `DELIVERY_RETRYABLE`: platform provably did NOT
 *   accept the message; caller MAY retry with the SAME Idempotency-Key (not cached by gateway).
 * - `deliveryState === "unknown"`                        -> HTTP 502 `DELIVERY_UNKNOWN`, always `retryable: false`:
 *   message may have reached the platform; cached under Idempotency-Key to prevent duplicate sends.
 * - `deliveryState === "rejected"` + `retryable: false` -> HTTP 422 `DELIVERY_REJECTED`: terminal refusal.
 *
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
    this.deliveryState = options.deliveryState;
    // Invariant: `retryable: true` means "safe to retry with the SAME Idempotency-Key", which is only
    // true when the platform provably did NOT accept the message (`deliveryState === "rejected"`).
    // Unknown-delivery outcomes are never auto-retryable at the gateway boundary (502 DELIVERY_UNKNOWN).
    this.retryable = options.deliveryState === "unknown" ? false : options.retryable;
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
    // `code` reflects whether delivery can be confirmed: `DELIVERY_RETRYABLE` is reserved for
    // errors where the platform definitively did NOT accept the message (`rejected` + `retryable`).
    return {
      ok: false,
      code: this.code,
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

  get code(): "DELIVERY_UNKNOWN" | "DELIVERY_RETRYABLE" | "DELIVERY_REJECTED" {
    return this.deliveryState === "unknown" ? "DELIVERY_UNKNOWN"
      : this.retryable ? "DELIVERY_RETRYABLE" : "DELIVERY_REJECTED";
  }

  get httpStatus(): 422 | 502 | 503 {
    if (this.retryable) return 503;
    if (this.deliveryState === "unknown") return 502;
    return 422;
  }
}

export function unsupportedMediaGroupError(platform: Platform): PlatformApiError {
  return unsupportedCapability(platform, "Photo albums require a Telegram bot");
}

export function unsupportedCapability(platform: Platform, message: string): PlatformApiError {
  return new PlatformApiError({ platform, message, retryable: false, deliveryState: "rejected" });
}

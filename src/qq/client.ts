import { PlatformApiError } from "../adapters/errors.js";
import type { QqCredentials, Scene } from "../protocol/types.js";
import type { QqTokenManager } from "./token.js";

const QQ_API_BASE = "https://api.bot.qq.com";
const QQ_REQUEST_TIMEOUT_MS = 30_000;
const TOKEN_INVALID_ERR_CODE = 40011027;
const SERVER_ERROR_MIN = 50_000_000;
const SERVER_ERROR_MAX = 59_999_999;
const MAX_SERVER_ERROR_RETRIES = 2;

export interface QqUploadFileOptions {
  fileType: 1 | 4;
  url?: string;
  fileData?: string;
  fileName?: string;
}

export interface QqSendMessageOptions {
  msgType: 0 | 7;
  content?: string;
  media?: { file_info: string };
  msgId?: string;
  msgSeq?: number;
}

interface QqErrorBody {
  err_code?: number | string;
  code?: number | string;
  message?: string;
  msg?: string;
  trace_id?: string;
  id?: string;
}

function extractErrCode(payload: QqErrorBody | null): number | undefined {
  if (!payload) return undefined;
  const raw = payload.err_code !== undefined ? payload.err_code : payload.code;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw))) return Number(raw);
  return undefined;
}

function isServerRetryableErr(errCode: number | undefined): boolean {
  return errCode !== undefined && errCode >= SERVER_ERROR_MIN && errCode <= SERVER_ERROR_MAX;
}

export class QqApiClient {
  constructor(
    private readonly tokenManager: QqTokenManager,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async uploadFile(
    creds: QqCredentials,
    scene: Scene,
    targetId: string,
    options: QqUploadFileOptions,
  ): Promise<string> {
    const path = scene === "group"
      ? `/v2/groups/${encodeURIComponent(targetId)}/files`
      : `/v2/users/${encodeURIComponent(targetId)}/files`;
    // QQ requires `file_name` for binary (`file_data`) uploads; supply a deterministic
    // default derived from file_type so fallback uploads never omit it.
    const defaultFileName = options.fileType === 1 ? "image.png" : "file.bin";
    const resolvedFileName = options.fileName?.trim() || (options.fileData ? defaultFileName : undefined);
    const payload = await this.request<{ file_info?: string } & QqErrorBody>(creds, path, {
      file_type: options.fileType,
      srv_send_msg: false,
      ...(options.url ? { url: options.url } : {}),
      ...(options.fileData ? { file_data: options.fileData } : {}),
      ...(resolvedFileName ? { file_name: resolvedFileName } : {}),
    });
    if (!payload.file_info) {
      throw new PlatformApiError({
        platform: "qq",
        message: "QQ file upload response missing file_info",
        status: 200,
        retryable: false,
        deliveryState: "rejected",
      });
    }
    return payload.file_info;
  }

  async sendMessage(
    creds: QqCredentials,
    scene: Scene,
    targetId: string,
    options: QqSendMessageOptions,
  ): Promise<{ id: string }> {
    const path = scene === "group"
      ? `/v2/groups/${encodeURIComponent(targetId)}/messages`
      : `/v2/users/${encodeURIComponent(targetId)}/messages`;
    const payload = await this.request<QqErrorBody>(creds, path, {
      msg_type: options.msgType,
      ...(options.content !== undefined ? { content: options.content } : {}),
      ...(options.media ? { media: options.media } : {}),
      ...(options.msgId ? { msg_id: options.msgId } : {}),
      ...(options.msgSeq !== undefined ? { msg_seq: options.msgSeq } : {}),
    });
    if (!payload.id) {
      // Never report `{ ok: true }` for a message that has no platform message ID.
      throw new PlatformApiError({
        platform: "qq",
        message: "QQ message API returned 200 without a message id (message state unconfirmed)",
        status: 200,
        retryable: false,
        deliveryState: "unknown",
      });
    }
    return { id: payload.id };
  }

  private async request<T extends QqErrorBody>(
    creds: QqCredentials,
    path: string,
    body: unknown,
    attempt: { authRetried?: boolean; serverRetries?: number } = {},
  ): Promise<T> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret);
    let response: Response;
    try {
      response = await this.fetchImpl(`${QQ_API_BASE}${path}`, {
        method: "POST",
        headers: {
          authorization: `QQBot ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(QQ_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // Network error / timeout after request may have reached QQ: delivery outcome is unknown.
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ OpenAPI ${path} request failed or timed out (delivery state unknown): ${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
        deliveryState: "unknown",
        cause: error,
      });
    }

    let payload: QqErrorBody | null = null;
    let rawText = "";
    try {
      rawText = await response.text();
      payload = rawText ? (JSON.parse(rawText) as QqErrorBody) : null;
    } catch {
      payload = null;
    }

    const errCode = extractErrCode(payload);
    const traceId = payload?.trace_id || response.headers.get("x-tps-trace-id") || undefined;

    // 1. Auth errors: 401 HTTP or business code 40011027 -> refresh token once and retry.
    if (response.status === 401 || errCode === TOKEN_INVALID_ERR_CODE) {
      if (!attempt.authRetried) {
        this.tokenManager.invalidate(creds.appId);
        return this.request<T>(creds, path, body, { ...attempt, authRetried: true });
      }
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ authentication failed (${response.status}, err_code=${errCode ?? "none"})`,
        status: response.status,
        ...(errCode !== undefined ? { platformCode: errCode } : {}),
        retryable: false,
        deliveryState: "rejected",
        ...(traceId ? { traceId } : {}),
      });
    }

    // 2. Official retryable server errors (50000000~59999999) or HTTP 5xx with explicit server code:
    //    bounded exponential backoff with jitter, reusing the exact body (including msg_id + msg_seq).
    if (isServerRetryableErr(errCode)) {
      const done = attempt.serverRetries ?? 0;
      if (done < MAX_SERVER_ERROR_RETRIES) {
        const backoffMs = 400 * (2 ** done) + Math.floor(Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        return this.request<T>(creds, path, body, { ...attempt, serverRetries: done + 1 });
      }
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ server error (err_code=${errCode}): ${payload?.message || payload?.msg || "internal error"}`,
        status: response.status,
        platformCode: errCode!,
        retryable: true,
        deliveryState: "unknown",
        ...(traceId ? { traceId } : {}),
      });
    }

    // 3. Rate limit (HTTP 429): explicitly rejected by gateway/proxy before processing.
    if (response.status === 429) {
      const retryAfterHeader = Number(response.headers.get("retry-after"));
      const retryAfter = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : 5;
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ rate limit exceeded (HTTP 429${errCode !== undefined ? `, err_code=${errCode}` : ""})`,
        status: 429,
        ...(errCode !== undefined ? { platformCode: errCode } : {}),
        retryable: true,
        deliveryState: "rejected",
        retryAfterSeconds: retryAfter,
        ...(traceId ? { traceId } : {}),
      });
    }

    // 4. HTTP 201/202: official async success — returns an error body (e.g. pending manual audit 304023/304024).
    //    Must never be surfaced as delivered; state is unknown/pending and must NOT be auto-retried.
    if (response.status === 201 || response.status === 202) {
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ message accepted asynchronously (HTTP ${response.status}, err_code=${errCode ?? "unknown"}${payload?.message ? `: ${payload.message}` : ""}); awaiting platform processing/audit, do not blind-retry`,
        status: response.status,
        ...(errCode !== undefined ? { platformCode: errCode } : {}),
        retryable: false,
        deliveryState: "unknown",
        ...(traceId ? { traceId } : {}),
      });
    }

    // 5. Any non-2xx HTTP status or explicit non-zero err_code on 200.
    if (!response.ok || (errCode !== undefined && errCode !== 0)) {
      const codeNum = errCode !== undefined ? errCode : undefined;
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ OpenAPI ${path} rejected (${response.status}${codeNum !== undefined ? `, err_code=${codeNum}` : ""}): ${payload?.message || payload?.msg || rawText.slice(0, 200) || "unknown error"}`,
        status: response.status,
        ...(codeNum !== undefined ? { platformCode: codeNum } : {}),
        retryable: false,
        deliveryState: "rejected",
        ...(traceId ? { traceId } : {}),
      });
    }

    return payload as T;
  }
}

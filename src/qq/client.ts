import { createHash } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { PlatformApiError } from "../adapters/errors.js";
import { pickAllowedExtra } from "../adapters/extrabody.js";
import type { QqCredentials, Scene } from "../protocol/types.js";
import type { QqTokenManager } from "./token.js";

const QQ_API_BASE = "https://api.bot.qq.com";
const QQ_REQUEST_TIMEOUT_MS = 30_000;
const QQ_MERGE_TIMEOUT_MS = 60_000;
const COS_PUT_TIMEOUT_MS = 60_000;
const TOKEN_INVALID_ERR_CODE = 40011027;
const SERVER_ERROR_MIN = 50_000_000;
const SERVER_ERROR_MAX = 59_999_999;
const MAX_SERVER_ERROR_RETRIES = 2;
const DEFAULT_UPLOAD_PART_SIZE_BYTES = 5 * 1024 * 1024;
const FILE_CHUNK_BYTES = 256 * 1024;
const MD5_10M_PREFIX_BYTES = 10_002_432;
const DEFAULT_PART_CONCURRENCY = 1;
const MAX_PART_CONCURRENCY = 4;
const DEFAULT_PART_RETRIES = 3;
const MAX_PART_RETRY_WINDOW_SECONDS = 240;

/** Return true if the IP address (v4 or v6) is loopback, private, link-local, or otherwise non-public. */
function isPrivateOrReservedIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    const a = parts[0]!, b = parts[1]!;
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) || // link-local (cloud metadata)
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224 // multicast/reserved
    );
  }
  const lower = ip.toLowerCase();
  return (
    lower === "::" || lower === "::1" ||
    lower.startsWith("fc") || lower.startsWith("fd") ||
    lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb") ||
    lower.startsWith("::ffff:127.") || lower.startsWith("::ffff:10.") || lower.startsWith("::ffff:192.168.") || lower.startsWith("::ffff:169.254.")
  );
}

function isPrivateIpv4MappedOrDirect(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) return true;
  if (isIP(clean) !== 0) return isPrivateOrReservedIp(clean);
  return false;
}

async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new PlatformApiError({ platform: "qq", message: "Invalid media URL", retryable: false, deliveryState: "rejected" });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PlatformApiError({ platform: "qq", message: "Media URL must use http(s)", retryable: false, deliveryState: "rejected" });
  }
  if (url.username || url.password) {
    throw new PlatformApiError({ platform: "qq", message: "Media URL must not contain credentials", retryable: false, deliveryState: "rejected" });
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host.includes(".") || isPrivateIpv4MappedOrDirect(host)) {
    throw new PlatformApiError({ platform: "qq", message: "Media URL host is not a public hostname", retryable: false, deliveryState: "rejected" });
  }
  return url;
}

export interface QqUploadFileOptions {
  fileType: 1 | 2 | 3 | 4;
  url?: string;
  fileData?: string;
  fileName?: string;
  uploadId?: string;
}

export type QqUploadSource = Uint8Array | { file: FileHandle; size: number };

async function* readUploadRange(source: QqUploadSource, start: number, size: number, scratch?: Buffer) {
  if (source instanceof Uint8Array) {
    yield source.subarray(start, start + size);
    return;
  }
  const end = start + size;
  for (let position = start; position < end;) {
    const length = Math.min(FILE_CHUNK_BYTES, end - position);
    const chunk = scratch ?? Buffer.allocUnsafe(length);
    const { bytesRead } = await source.file.read(chunk, 0, length, position);
    if (bytesRead === 0) throw new Error("Unexpected end of QQ media file");
    position += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

const QQ_RESERVED_BODY_KEYS = new Set([
  "msg_type", "content", "markdown", "media", "msg_id", "msg_seq", "event_id", "is_wakeup", "srv_send_msg", "suggest_prompt",
  "url", "file_data", "file_info", "file_type", "card", "input_notify", "image",
]);

export interface QqSendMessageOptions {
  msgType: 0 | 2 | 6 | 7 | 8;
  content?: string;
  markdown?: { content: string; force_verify_image_resource?: boolean };
  suggestPrompt?: Array<{ text: string }>;
  isWakeup?: boolean;
  media?: { file_info: string };
  msgId?: string;
  eventId?: string;
  msgSeq?: number;
  card?: { type: "tuwen"; content: { title: string; description: string; url: string; pic_url: string } };
  inputNotify?: { input_type: 1; input_second: number };
  image?: string;
  extraBody?: Record<string, unknown>;
}

interface QqErrorBody {
  err_code?: number | string;
  code?: number | string;
  message?: string;
  msg?: string;
  trace_id?: string;
  id?: string;
  ext_info?: { ref_idx?: string };
}

export function qqMessagePath(scene: Scene, targetId: string): string {
  const target = encodeURIComponent(targetId);
  if (scene === "channel") return `/channels/${target}/messages`;
  if (scene === "channelDm") return `/dms/${target}/messages`;
  return `/v2/${scene === "group" ? "groups" : "users"}/${target}/messages`;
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

// Upload-stage errors (`isUpload: true`, srv_send_msg=false -> NO message sent) that official docs say
// to retry (channel error 40093001, send timeout 850027, proxy error 850012):
const UPLOAD_RETRYABLE_ERR_CODES = new Set([40093001, 850027, 850012]);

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
    const defaultFileName = options.fileType === 1 ? "image.png" : options.fileType === 2 ? "video.mp4" : options.fileType === 3 ? "voice.silk" : "file.bin";
    const needsFileName = Boolean(options.fileData || options.uploadId);
    const resolvedFileName = options.fileName?.trim() || (needsFileName ? defaultFileName : undefined);
    const payload = await this.request<{ file_info?: string } & QqErrorBody>(creds, path, {
      file_type: options.fileType,
      srv_send_msg: false,
      ...(options.url ? { url: options.url } : {}),
      ...(options.fileData ? { file_data: options.fileData } : {}),
      ...(options.uploadId ? { upload_id: options.uploadId } : {}),
      ...(resolvedFileName ? { file_name: resolvedFileName } : {}),
    }, { isUpload: true, timeoutMs: options.uploadId ? QQ_MERGE_TIMEOUT_MS : QQ_REQUEST_TIMEOUT_MS });
    if (!payload.file_info) {
      throw new PlatformApiError({
        platform: "qq",
        message: "QQ file upload response missing file_info (no message sent; safe to retry)",
        status: 200,
        retryable: true,
        deliveryState: "rejected",
        ...(payload.trace_id ? { traceId: payload.trace_id } : {}),
      });
    }
    return payload.file_info;
  }

  async sendMessage(
    creds: QqCredentials,
    scene: Scene,
    targetId: string,
    options: QqSendMessageOptions,
  ): Promise<{ id: string; refIdx?: string }> {
    const path = qqMessagePath(scene, targetId);
    // Official contract: when `markdown` is provided, `content` must be omitted (never send both).
    // `is_wakeup` (interaction recall) is an active message mutually exclusive with `msg_id` / `event_id` / `msg_seq`.
    const extra = pickAllowedExtra(options.extraBody, QQ_RESERVED_BODY_KEYS);
    const channel = scene === "channel" || scene === "channelDm";
    const payload = await this.request<QqErrorBody>(creds, path, {
      ...extra,
      ...(!channel ? { msg_type: options.msgType } : {}),
      ...(options.msgType === 2 && options.markdown
        ? { markdown: options.markdown }
        : options.content !== undefined
          ? { content: options.content }
          : {}),
      ...(options.media ? { media: options.media } : {}),
      ...(options.card ? { card: options.card } : {}),
      ...(options.inputNotify ? { input_notify: options.inputNotify } : {}),
      ...(options.image ? { image: options.image } : {}),
      ...(options.suggestPrompt && options.suggestPrompt.length > 0 ? { suggest_prompt: options.suggestPrompt } : {}),
      ...(options.isWakeup ? { is_wakeup: true } : {}),
      ...(!options.isWakeup && options.msgId ? { msg_id: options.msgId } : {}),
      ...(!options.isWakeup && !options.msgId && options.eventId ? { event_id: options.eventId } : {}),
      ...(!channel && !options.isWakeup && options.msgSeq !== undefined ? { msg_seq: options.msgSeq } : {}),
    }, { allowEmpty: options.msgType === 6 });
    if (!payload.id && options.msgType !== 6) {
      // Never report `{ ok: true }` for a message that has no platform message ID.
      throw new PlatformApiError({
        platform: "qq",
        message: "QQ message API returned 200 without a message id (message state unconfirmed)",
        status: 200,
        retryable: false,
        deliveryState: "unknown",
        ...(payload.trace_id ? { traceId: payload.trace_id } : {}),
      });
    }
    return { id: payload.id ?? "", ...(payload.ext_info?.ref_idx ? { refIdx: payload.ext_info.ref_idx } : {}) };
  }

  acknowledgeInteraction(creds: QqCredentials, id: string) {
    return this.openApi(creds, "PUT", `/interactions/${encodeURIComponent(id)}`, { code: 0 });
  }

  async sendStream(creds: QqCredentials, targetId: string, body: {
    input_mode: "replace";
    input_state: 1 | 10;
    index: number;
    content_type: "text" | "markdown";
    content_raw: string;
    msg_id: string;
    msg_seq: number;
    stream_msg_id?: string;
  }) {
    const result = await this.request<QqErrorBody>(creds, `/v2/users/${encodeURIComponent(targetId)}/stream_messages`, body, { retryServer: false });
    if (typeof result.id !== "string" || !result.id || (body.stream_msg_id && body.stream_msg_id !== result.id)) {
      throw new PlatformApiError({ platform: "qq", message: "QQ did not confirm the stream message ID", retryable: false, deliveryState: "unknown" });
    }
    return result as QqErrorBody & { id: string };
  }

  openApi<T = unknown>(creds: QqCredentials, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, allowEmpty = method === "DELETE" || method === "PUT") {
    return this.request<T>(creds, path, body, { method, allowEmpty, allowArray: method === "GET", retryServer: method === "GET" });
  }

  async uploadMarkdownImage(creds: QqCredentials, image: { bytes: Buffer<ArrayBuffer>; fileName: string; contentType: string }) {
    const md5 = createHash("md5").update(image.bytes).digest("hex");
    const task = await this.openApi<{ upload_id?: string; presigned_url?: string }>(creds, "POST", "/v2/media-images/prepare", {
      file_name: image.fileName, file_size: image.bytes.byteLength, content_type: image.contentType,
      md5, sha1: createHash("sha1").update(image.bytes).digest("hex"),
    });
    const url = typeof task.presigned_url === "string" ? URL.parse(task.presigned_url) : null;
    if (!task.upload_id || !url || url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname.endsWith(".myqcloud.com")) {
      throw new Error("QQ returned an invalid image upload session");
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url.href, { method: "PUT", headers: { "content-type": image.contentType },
        body: image.bytes, redirect: "error", signal: AbortSignal.timeout(COS_PUT_TIMEOUT_MS) });
    } catch {
      throw new Error("QQ image upload failed");
    }
    await response.body?.cancel();
    if (!response.ok) throw new Error(`QQ image upload failed (HTTP ${response.status})`);
    if (response.headers.get("etag")?.replace(/^"|"$/g, "").toLowerCase() !== md5) throw new Error("QQ image upload returned an invalid ETag");
    return this.openApi(creds, "POST", "/v2/media-images/complete", { upload_id: task.upload_id, md5 });
  }

  /**
   * Stage a Worker-supplied public media URL on disk for the COS upload.
   * The caller owns the file handle until it calls release.
   */
  async downloadMediaFile(
    url: string,
    maxBytes: number,
    timeoutMs = 60_000,
  ): Promise<{ file: FileHandle; size: number; contentType: string; fileNameFromUrl?: string; release(): Promise<void> }> {
    let currentUrl = url;
    let response: Response | null = null;

    // Follow redirects manually (up to 3 hops) and validate every hop's target host against SSRF.
    for (let hop = 0; hop <= 3; hop++) {
      const parsed = await assertPublicHttpUrl(currentUrl);
      try {
        response = await this.fetchImpl(parsed.toString(), {
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "manual",
        });
      } catch (error) {
        throw new PlatformApiError({
          platform: "qq",
          message: `Failed to fetch media URL for chunked upload: ${error instanceof Error ? error.message : String(error)}`,
          retryable: true,
          deliveryState: "rejected",
          cause: error,
        });
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location || hop === 3) {
          throw new PlatformApiError({
            platform: "qq",
            message: "Media URL redirected too many times or without Location",
            retryable: false,
            deliveryState: "rejected",
          });
        }
        currentUrl = new URL(location, parsed).toString();
        response = null;
        continue;
      }
      break;
    }

    if (!response || !response.ok || response.status !== 200 || response.headers.has("content-range")) {
      const status = response?.status ?? 502;
      const isPartial = response?.status === 206 || Boolean(response?.headers.has("content-range"));
      await response?.body?.cancel().catch(() => {});
      throw new PlatformApiError({
        platform: "qq",
        // Partial responses (206 / Content-Range) would silently truncate files (e.g. half a ZIP):
        // reject outright with terminal status (never start upload_prepare or send a corrupt archive).
        message: isPartial
          ? `Media URL returned partial content (HTTP ${status}, Content-Range) — refusing to upload a truncated file`
          : `Media URL returned HTTP ${status} during download`,
        status,
        retryable: isPartial ? false : (status >= 500 || status === 429),
        deliveryState: "rejected",
      });
    }
    const reader = response.body?.getReader();
    let directory: string | undefined;
    let file: FileHandle | undefined;
    const release = async () => {
      await file?.close().catch((error: NodeJS.ErrnoException) => {
        console.warn("[gateway] Failed to close a QQ media download:", error.code);
      });
      if (directory) await rm(directory, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
        console.warn("[gateway] Failed to remove a QQ media download:", error.code);
      });
    };
    const sizeError = () => new PlatformApiError({
      platform: "qq",
      message: `Media exceeds ${Math.floor(maxBytes / (1024 * 1024))}MB size limit`,
      retryable: false,
      deliveryState: "rejected",
    });
    try {
      const declaredLength = Number(response.headers.get("content-length") || 0);
      if (declaredLength > maxBytes) throw sizeError();

      directory = await mkdtemp(join(tmpdir(), "gateway-qq-media-"));
      file = await open(join(directory, "media"), "wx+", 0o600);
      if (process.platform !== "win32") {
        // The open descriptor keeps the file readable, and the OS reclaims it even after a crash.
        await rm(directory, { recursive: true });
        directory = undefined;
      }

      let received = 0;
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > maxBytes) throw sizeError();
          // Finish writing each chunk before pulling the next one from the response.
          let offset = 0;
          while (offset < value.byteLength) {
            const { bytesWritten } = await file.write(value, offset, value.byteLength - offset);
            if (bytesWritten === 0) throw new Error("QQ media download write made no progress");
            offset += bytesWritten;
          }
        }
      }
      // Fetch decodes compressed bodies while Content-Length still describes the encoded bytes.
      const contentEncoding = (response.headers.get("content-encoding") || "identity").trim().toLowerCase();
      if (declaredLength > 0 && contentEncoding === "identity" && received !== declaredLength) {
        throw new PlatformApiError({
          platform: "qq",
          message: `Media URL body length mismatch (expected ${declaredLength}, got ${received} bytes)`,
          retryable: true,
          deliveryState: "rejected",
        });
      }
      const contentType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0]!.trim().toLowerCase();
      let fileNameFromUrl: string | undefined;
      try {
        const lastSeg = new URL(currentUrl).pathname.split("/").filter(Boolean).pop();
        if (lastSeg) fileNameFromUrl = decodeURIComponent(lastSeg).replace(/[\r\n"]/g, "");
      } catch {
        // Ignore malformed path segments.
      }
      return { file, size: received, contentType, ...(fileNameFromUrl ? { fileNameFromUrl } : {}), release };
    } catch (error) {
      await release();
      if (error instanceof PlatformApiError) throw error;
      throw new PlatformApiError({
        platform: "qq",
        message: `Failed to stage media URL for chunked upload: ${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        deliveryState: "rejected",
        cause: error,
      });
    } finally {
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }

  /**
   * Official chunked upload for large local media (`srv_send_msg: false` throughout, so no message is
   * ever sent to the user unless this method returns a `file_info` string):
   *   1. POST {sceneBase}/upload_prepare  (file_type, file_size, file_name, md5, sha1, md5_10m)
   *   2. PUT each part to its presigned COS URL (NO QQ auth header), retrying per upload_config
   *   3. POST {sceneBase}/upload_part_finish for each finished part
   *   4. POST {sceneBase}/files with upload_id to merge -> file_info
   * Single & group endpoints are isolated by QQ; `scene` selects the matching path throughout.
   */
  async uploadFileChunked(
    creds: QqCredentials,
    scene: Scene,
    targetId: string,
    fileType: 1 | 2 | 3 | 4,
    source: QqUploadSource,
    fileName: string,
  ): Promise<string> {
    const basePath = scene === "group"
      ? `/v2/groups/${encodeURIComponent(targetId)}`
      : `/v2/users/${encodeURIComponent(targetId)}`;

    const size = source instanceof Uint8Array ? source.byteLength : source.size;
    const md5 = createHash("md5");
    const sha1 = createHash("sha1");
    const prefixMd5 = createHash("md5");
    let prefixRemaining = MD5_10M_PREFIX_BYTES;
    const scratch = source instanceof Uint8Array ? undefined : Buffer.allocUnsafe(FILE_CHUNK_BYTES);
    for await (const chunk of readUploadRange(source, 0, size, scratch)) {
      md5.update(chunk);
      sha1.update(chunk);
      if (prefixRemaining > 0) {
        const prefixSize = Math.min(prefixRemaining, chunk.byteLength);
        prefixMd5.update(chunk.subarray(0, prefixSize));
        prefixRemaining -= prefixSize;
      }
    }

    const prepare = await this.request<{
      upload_id?: string;
      block_size?: string;
      parts?: Array<{ index?: number; presigned_url?: string; block_size?: string }>;
      upload_config?: { concurrency?: number; retry_timeout?: number; retry_delay?: number };
    } & QqErrorBody>(creds, `${basePath}/upload_prepare`, {
      file_type: fileType,
      file_size: String(size),
      file_name: fileName,
      md5: md5.digest("hex"),
      sha1: sha1.digest("hex"),
      md5_10m: prefixMd5.digest("hex"),
    }, { isUpload: true });

    if (!prepare.upload_id || !Array.isArray(prepare.parts) || prepare.parts.length === 0) {
      throw new PlatformApiError({
        platform: "qq",
        message: "QQ upload_prepare response missing upload_id or parts (no message sent)",
        status: 200,
        retryable: true,
        deliveryState: "rejected",
      });
    }

    const uploadId = prepare.upload_id;
    const defaultBlockSize = parsePositiveInt(prepare.block_size, DEFAULT_UPLOAD_PART_SIZE_BYTES);
    const rawParts = prepare.parts;
    // Sort by `index` so parts are processed in deterministic order regardless of server array order.
    const sortedParts = [...rawParts].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    // Docs mention 0-based indices, but live QQ OpenAPI returns 1-based contiguous indices (1, 2, ...).
    // Accept either 0-based or 1-based contiguous sequences and echo the exact index back to upload_part_finish.
    const baseIndex = sortedParts[0]?.index;
    if (baseIndex !== 0 && baseIndex !== 1) {
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ upload_prepare returned unsupported starting part index (${String(baseIndex)}) (no message sent)`,
        status: 200,
        retryable: false,
        deliveryState: "rejected",
      });
    }
    let cursor = 0;
    const parts: Array<{
      index: number;
      presignedUrl: string;
      start: number;
      size: number;
    }> = [];
    for (let i = 0; i < sortedParts.length; i++) {
      const p = sortedParts[i]!;
      const expectedIndex = baseIndex + i;
      // Reject duplicate/gapped indices (e.g. [0,0,2] or [1,1,3]) before uploading anything
      // so we never confirm the same part_index twice for different bytes.
      if (p.index !== expectedIndex) {
        throw new PlatformApiError({
          platform: "qq",
          message: `QQ upload_prepare returned non-contiguous part index (expected ${expectedIndex}, got ${String(p.index)}) (no message sent)`,
          status: 200,
          retryable: false,
          deliveryState: "rejected",
        });
      }
      const index = p.index;
      if (typeof p.presigned_url !== "string" || !p.presigned_url.startsWith("https://")) {
        throw new PlatformApiError({
          platform: "qq",
          message: `QQ upload_prepare returned invalid presigned_url for part ${index} (no message sent)`,
          status: 200,
          retryable: false,
          deliveryState: "rejected",
        });
      }
      const blockSize = parsePositiveInt(p.block_size, defaultBlockSize);
      if (cursor >= size) {
        throw new PlatformApiError({
          platform: "qq",
          message: `QQ upload_prepare returned more parts than file size requires (no message sent)`,
          status: 200,
          retryable: false,
          deliveryState: "rejected",
        });
      }
      const end = Math.min(size, cursor + blockSize);
      parts.push({
        index,
        presignedUrl: p.presigned_url,
        start: cursor,
        size: end - cursor,
      });
      cursor = end;
    }

    // Full file must be covered exactly once (e.g. reject [0,1] part manifest for a 13MiB file that only slices 10MiB).
    if (cursor !== size) {
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ upload_prepare parts do not cover full file (${cursor}/${size} bytes) (no message sent)`,
        status: 200,
        retryable: false,
        deliveryState: "rejected",
      });
    }

    const cfg = prepare.upload_config ?? {};
    const concurrency = Math.min(
      MAX_PART_CONCURRENCY,
      Math.max(1, parsePositiveInt(cfg.concurrency, DEFAULT_PART_CONCURRENCY)),
    );
    const maxRetries = DEFAULT_PART_RETRIES;
    const retryDelayMs = Math.min(3_000, Math.max(200, parsePositiveInt(cfg.retry_delay, 1) * 500));
    const retryWindowSec = Math.min(MAX_PART_RETRY_WINDOW_SECONDS, parsePositiveInt(cfg.retry_timeout, 120));
    const retryDeadline = Date.now() + retryWindowSec * 1000;

    // Upload parts with bounded concurrency; presigned URLs are self-authenticated (NO QQ auth header).
    let nextPart = 0;
    let fatalError: unknown = null;
    const worker = async () => {
      while (nextPart < parts.length) {
        if (fatalError) return;
        const part = parts[nextPart++]!;
        try {
          const partMd5 = await this.uploadPartWithRetry(source, part, maxRetries, retryDelayMs, retryDeadline);
          await this.runUploadStepWithRetry(
            () => this.request(creds, `${basePath}/upload_part_finish`, {
              upload_id: uploadId,
              part_index: part.index,
              block_size: String(part.size),
              md5: partMd5,
            }, { isUpload: true }),
            maxRetries,
            retryDelayMs,
            retryDeadline,
          );
        } catch (error) {
          if (!fatalError) fatalError = error;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, parts.length) }, () => worker()));

    if (fatalError) {
      // Preserve classification: never leak non-PlatformApiError raw throws without context.
      if (fatalError instanceof PlatformApiError) throw fatalError;
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ chunked upload failed before merge (no message sent): ${fatalError instanceof Error ? fatalError.message : String(fatalError)}`,
        retryable: true,
        deliveryState: "rejected",
        cause: fatalError,
      });
    }

    // Final merge at POST .../files with upload_id (official contract: url omitted/empty).
    // Retry transient BDH/5xx errors (e.g. HTTP 500 err_code=850012 "bdh need retry") before giving up.
    return this.runUploadStepWithRetry(
      () => this.uploadFile(creds, scene, targetId, {
        fileType,
        fileName,
        uploadId,
      }),
      maxRetries,
      retryDelayMs,
      retryDeadline,
    );
  }

  private async runUploadStepWithRetry<T>(
    fn: () => Promise<T>,
    maxRetries: number,
    retryDelayMs: number,
    retryDeadline: number,
  ): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        if (Date.now() >= retryDeadline) break;
        const waitMs = Math.min(retryDelayMs * attempt, Math.max(0, retryDeadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      try {
        return await fn();
      } catch (error) {
        lastErr = error;
        // Only retry explicitly retryable upload-stage errors (e.g. HTTP 500 err_code=850012 "bdh need retry",
        // 40093001, 850027, 429, network timeout); fail immediately on terminal rejections (40093002, 850019, etc.).
        if (!(error instanceof PlatformApiError) || !error.retryable) {
          throw error;
        }
      }
    }
    throw lastErr;
  }

  private async uploadPartWithRetry(
    source: QqUploadSource,
    part: { index: number; presignedUrl: string; start: number; size: number },
    maxRetries: number,
    retryDelayMs: number,
    retryDeadline: number,
  ): Promise<string> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        if (Date.now() >= retryDeadline) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryDelayMs * attempt, Math.max(0, retryDeadline - Date.now()))));
      }
      const md5 = createHash("md5");
      let readBytes = 0;
      async function* readPart() {
        for await (const chunk of readUploadRange(source, part.start, part.size)) {
          md5.update(chunk);
          readBytes += chunk.byteLength;
          yield chunk;
        }
      }
      const stream = Readable.from(readPart(), { objectMode: false, highWaterMark: 1 });
      const settled = finished(stream, { cleanup: true }).catch(() => {});
      try {
        const response = await this.fetchImpl(part.presignedUrl, {
          method: "PUT",
          headers: { "content-length": String(part.size) },
          body: Readable.toWeb(stream, { strategy: { highWaterMark: 0 } }) as ReadableStream<Uint8Array>,
          duplex: "half",
          redirect: "error",
          signal: AbortSignal.timeout(COS_PUT_TIMEOUT_MS),
        });
        if (response.ok) {
          await response.body?.cancel().catch(() => {});
          if (readBytes !== part.size) throw new Error("COS PUT finished before the full part was read");
          return md5.digest("hex");
        }
        const text = await response.text().catch(() => "");
        lastErr = new Error(`COS PUT HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
      } catch (error) {
        lastErr = error;
      } finally {
        stream.destroy();
        await settled;
      }
    }

    throw new PlatformApiError({
      platform: "qq",
      message: `QQ chunked upload part ${part.index} failed after retries (no message sent): ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      retryable: true,
      deliveryState: "rejected",
      cause: lastErr,
    });
  }

  private async request<T>(
    creds: QqCredentials,
    path: string,
    body: unknown,
    opts: { isUpload?: boolean; timeoutMs?: number; method?: string; allowEmpty?: boolean; allowArray?: boolean; retryServer?: boolean } = {},
    attempt: { authRetried?: boolean; serverRetries?: number } = {},
  ): Promise<T> {
    // File uploads use srv_send_msg=false: even on timeout/5xx no message was dispatched to the user,
    // so upload-stage failures are always `rejected` (never cached as unknown-delivery under a key).
    const isUpload = opts.isUpload === true;
    const timeoutMs = opts.timeoutMs ?? QQ_REQUEST_TIMEOUT_MS;
    const uploadFailureState = isUpload
      ? { deliveryState: "rejected" as const, retryable: true }
      : null;

    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret);
    let response: Response;
    try {
      response = await this.fetchImpl(`${QQ_API_BASE}${path}`, {
        method: opts.method ?? "POST",
        headers: {
          authorization: `QQBot ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Network error / timeout after request may have reached QQ: delivery outcome is unknown.
      throw new PlatformApiError({
        platform: "qq",
        message: isUpload
          ? `QQ media upload ${path} failed or timed out (no message sent, safe to retry): ${error instanceof Error ? error.message : String(error)}`
          : `QQ OpenAPI ${path} request failed or timed out (delivery state unknown): ${error instanceof Error ? error.message : String(error)}`,
        retryable: isUpload ? true : false,
        deliveryState: uploadFailureState ? uploadFailureState.deliveryState : "unknown",
        cause: error,
      });
    }

    let payload: QqErrorBody | null = null;
    let data: unknown;
    let rawText = "";
    let bodyReadFailed = false;
    try {
      rawText = await response.text();
      const parsed: unknown = rawText ? JSON.parse(rawText) : opts.allowEmpty ? {} : null;
      payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as QqErrorBody : null;
      data = payload ?? (opts.allowArray && Array.isArray(parsed) ? parsed : null);
      if (!data) bodyReadFailed = true;
    } catch {
      payload = null;
      bodyReadFailed = true;
    }

    const errCode = extractErrCode(payload);
    const traceId = payload?.trace_id || response.headers.get("x-tps-trace-id") || undefined;

    // 1. Auth errors: 401 HTTP or business code 40011027 -> refresh token once and retry.
    if (response.status === 401 || errCode === TOKEN_INVALID_ERR_CODE) {
      if (!attempt.authRetried) {
        this.tokenManager.invalidate(creds.appId);
        return this.request<T>(creds, path, body, opts, { ...attempt, authRetried: true });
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
    if (isServerRetryableErr(errCode) && opts.retryServer !== false) {
      const done = attempt.serverRetries ?? 0;
      if (done < MAX_SERVER_ERROR_RETRIES) {
        const backoffMs = 400 * (2 ** done) + Math.floor(Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        return this.request<T>(creds, path, body, opts, { ...attempt, serverRetries: done + 1 });
      }
      throw new PlatformApiError({
        platform: "qq",
        message: isUpload
          ? `QQ media upload server error (err_code=${errCode}, no message sent): ${payload?.message || payload?.msg || "internal error"}`
          : `QQ server error (err_code=${errCode}): ${payload?.message || payload?.msg || "internal error"}`,
        status: response.status,
        platformCode: errCode!,
        retryable: isUpload,
        deliveryState: isUpload ? "rejected" : "unknown",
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
        message: isUpload
          ? `QQ media upload accepted asynchronously (HTTP ${response.status}, no message sent yet)`
          : `QQ message accepted asynchronously (HTTP ${response.status}, err_code=${errCode ?? "unknown"}${payload?.message ? `: ${payload.message}` : ""}); awaiting platform processing/audit, do not blind-retry`,
        status: response.status,
        ...(errCode !== undefined ? { platformCode: errCode } : {}),
        retryable: isUpload,
        deliveryState: isUpload ? "rejected" : "unknown",
        ...(traceId ? { traceId } : {}),
      });
    }

    // 5. HTTP 5xx without a specific 5xxxxxxx code, or unreadable/empty body after 2xx headers:
    //    for message sends delivery cannot be confirmed (`unknown`); for uploads nothing was sent.
    if ((response.status >= 500 && !response.ok) || (response.ok && bodyReadFailed)) {
      const detail = payload?.message || payload?.msg || rawText.slice(0, 200) || "empty body";
      throw new PlatformApiError({
        platform: "qq",
        message: isUpload
          ? `QQ media upload ${path} failed (${response.status}${errCode !== undefined ? `, err_code=${errCode}` : ""}, no message sent): ${detail}`
          : `QQ OpenAPI ${path} returned ${response.status} with unreadable/unexpected body (delivery state unknown): ${rawText.slice(0, 200) || "empty body"}`,
        status: response.status,
        ...(errCode !== undefined ? { platformCode: errCode } : {}),
        retryable: isUpload,
        deliveryState: isUpload ? "rejected" : "unknown",
        ...(traceId ? { traceId } : {}),
      });
    }

    if (isServerRetryableErr(errCode)) {
      throw new PlatformApiError({
        platform: "qq", message: `QQ server error (err_code=${errCode})`, platformCode: errCode,
        retryable: false, deliveryState: "unknown", ...(traceId ? { traceId } : {}),
      });
    }

    // 6. Explicit non-2xx HTTP rejection or non-zero err_code on 200: platform refused the request.
    if (!response.ok || (errCode !== undefined && errCode !== 0)) {
      const codeNum = errCode !== undefined ? errCode : undefined;
      const uploadRetryable = isUpload && codeNum !== undefined && UPLOAD_RETRYABLE_ERR_CODES.has(codeNum);
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ OpenAPI ${path} rejected (${response.status}${codeNum !== undefined ? `, err_code=${codeNum}` : ""}): ${payload?.message || payload?.msg || rawText.slice(0, 200) || "unknown error"}`,
        status: response.status,
        ...(codeNum !== undefined ? { platformCode: codeNum } : {}),
        retryable: uploadRetryable,
        deliveryState: "rejected",
        ...(traceId ? { traceId } : {}),
      });
    }

    return data as T;
  }
}

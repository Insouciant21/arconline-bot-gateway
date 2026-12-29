import { extname } from "node:path";
import { PlatformApiError } from "./errors.js";
import { signValidationChallenge, verifyWebhookSignature } from "../crypto/qq-ed25519.js";
import type { BotRecord } from "../db/repositories.js";
import type { BotCredentials, OutboundMediaMessage, OutboundMessage, QqCredentials } from "../protocol/types.js";
import type { QqApiClient } from "../qq/client.js";
import type {
  AdapterSendContext,
  AdapterSendResult,
  AdapterWebhookResult,
  ChannelAdapter,
  DeliveryTarget,
} from "./types.js";

const MAX_WEBHOOK_SKEW_SECONDS = 5 * 60;
const VALID_PLAIN_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const VALID_UNIX_TS = /^\d{1,20}$/;
// Official docs say file_data <=5MiB, but live testing shows base64 above ~1.5-2MiB triggers 850012
// (`call inner proxy error`). Keep binary direct upload only for small thumbnails (<1MiB) and use
// official chunked upload (upload_prepare -> COS PUT -> part_finish -> merge) for everything larger.
const MAX_QQ_DIRECT_UPLOAD_BYTES = 1 * 1024 * 1024;
// Above this size (or for any file mediaType) skip URL pull & base64 entirely and go straight to chunked upload.
const CHUNKED_UPLOAD_THRESHOLD_BYTES = 5 * 1024 * 1024;
const QQ_SOFT_LIMIT_BYTES: Record<1 | 2 | 3 | 4, number> = {
  1: 20 * 1024 * 1024, // image soft limit 20MB
  2: 30 * 1024 * 1024, // video soft limit 30MB
  3: 20 * 1024 * 1024, // voice soft limit 20MB
  4: 200 * 1024 * 1024, // file soft limit 200MB (also hard limit)
};
const MAX_CHUNKED_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100MB memory cap per remote URL download
const CHUNKED_DOWNLOAD_TIMEOUT_MS = 60_000;
// Errors from `/files` URL pull indicating QQ could not fetch/relay the URL itself (as opposed to
// rejecting the file's format/size/daily-quota): worth retrying over chunked upload from local bytes.
const URL_PULL_TRANSPORT_FALLBACK_CODES = new Set([40093007, 850026, 850027, 40093001, 850012]);

function defaultBinaryFileName(fileType: 1 | 2 | 3 | 4, contentType: string): string {
  const mimeExtMap: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp",
    "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav",
    "audio/ogg": "ogg", "audio/silk": "silk", "application/pdf": "pdf", "application/zip": "zip",
    "application/x-zip-compressed": "zip",
  };
  const ext = mimeExtMap[contentType.toLowerCase()]
    ?? (fileType === 1 ? "png" : fileType === 2 ? "mp4" : fileType === 3 ? "silk" : "bin");
  if (fileType === 1 && (contentType.toLowerCase() === "image/png" || !mimeExtMap[contentType.toLowerCase()])) return "image.png";
  return `media.${ext}`;
}

interface QqWebhookPayload {
  op: number;
  id?: string;
  t?: string;
  d?: Record<string, unknown>;
}

interface QqMessageAuthor {
  id?: string;
  user_openid?: string;
  member_openid?: string;
}

interface QqMessageData {
  id?: string;
  content?: string;
  timestamp?: string;
  group_openid?: string;
  message_type?: number;
  message_scene?: { ext?: unknown };
  author?: QqMessageAuthor;
  attachments?: Array<{
    url?: string;
    content_type?: string;
    filename?: string;
    size?: number;
    width?: number;
    height?: number;
  }>;
  mentions?: Array<{
    id?: string;
    member_openid?: string;
    username?: string;
    member_nickname?: string;
    bot?: boolean;
    is_you?: boolean;
    scope?: string;
  }>;
  msg_elements?: Array<{ msg_idx?: string; content?: string; message_type?: number }>;
}

function cleanText(raw: string | undefined): string {
  return (raw || "").trim();
}

/**
 * Group messages: QQ strips the leading bot @mention from `content`, but some client versions
 * still prepend `<@!botId>` (or `<@botId>`). Strip only leading mention tokens so mentions of
 * other users inside the message body are preserved.
 */
function stripLeadingGroupMention(raw: string | undefined, mentions?: QqMessageData["mentions"]): string {
  // Only strip leading `<@...>` tokens that are confirmed (via `mentions[].is_you`) to be this bot itself.
  // A user typing `<@member_2> /run a` (mentioning another member first) must NOT lose that mention.
  const botIds = new Set<string>();
  for (const m of mentions ?? []) {
    if (m?.is_you === true) {
      if (m.id) botIds.add(m.id);
      if (m.member_openid) botIds.add(m.member_openid);
    }
  }
  let text = raw || "";
  if (botIds.size === 0) return text.trim();
  while (true) {
    const match = text.match(/^\s*<@!?([A-Za-z0-9_-]+)>\s*/);
    if (!match || !botIds.has(match[1]!)) break;
    text = text.slice(match[0].length);
  }
  return text.trim();
}

function buildRawMessagePayload(data: QqMessageData): Record<string, unknown> {
  // Shallow-clone top-level object and filter `auth_token=` out of message_scene.ext so no platform
  // context credential leaks to Workers, while preserving msg_elements, ark_data, nudge, etc. verbatim.
  const cloned: Record<string, unknown> = { ...(data as unknown as Record<string, unknown>) };
  if (data.message_scene && Array.isArray(data.message_scene.ext)) {
    cloned.message_scene = {
      ...data.message_scene,
      ext: data.message_scene.ext.filter((item) => typeof item === "string" && !item.startsWith("auth_token=")),
    };
  }
  return cloned;
}

function parseSceneExt(raw: unknown): Record<string, string> {
  if (!Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const key = item.slice(0, eq);
    // Only whitelist non-sensitive indexing keys (never forward auth_token).
    if (key === "msg_idx" || key === "ref_msg_idx") out[key] = item.slice(eq + 1);
  }
  return out;
}

export class QqAdapter implements ChannelAdapter {
  readonly platform = "qq" as const;
  readonly maxReplyMessages = 5;
  /** QQ C2C passive replies allow at most 4 replies per msg_id; group default is 5. */
  static readonly c2cMaxReplyMessages = 4;

  constructor(private readonly qqClient: QqApiClient) {}

  validateCredentials(raw: unknown, existing?: BotCredentials): QqCredentials {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const prev = existing as QqCredentials | undefined;
    const appId = typeof obj.appId === "string" && obj.appId.trim()
      ? obj.appId.trim()
      : prev?.appId ?? "";
    const clientSecret = typeof obj.clientSecret === "string" && obj.clientSecret.trim()
      ? obj.clientSecret.trim()
      : prev?.clientSecret ?? "";
    if (!appId || !clientSecret) {
      throw new Error("QQ bot requires non-empty appId and clientSecret");
    }
    return { appId, clientSecret };
  }

  async handleWebhook(bot: BotRecord, req: Request, nowSeconds: () => number): Promise<AdapterWebhookResult> {
    const creds = bot.credentials as QqCredentials;
    const rawBody = await req.text();
    const signature = req.headers.get("x-signature-ed25519") ?? undefined;
    const timestamp = req.headers.get("x-signature-timestamp") ?? undefined;
    const signatureValid = Boolean(
      signature &&
      timestamp &&
      verifyWebhookSignature(creds.clientSecret, timestamp, signature, rawBody),
    );

    if (signature && !signatureValid) {
      return { response: Response.json({ error: "Invalid signature" }, { status: 401 }) };
    }

    let payload: QqWebhookPayload;
    try {
      payload = JSON.parse(rawBody) as QqWebhookPayload;
    } catch {
      return { response: Response.json({ error: "Invalid JSON" }, { status: 400 }) };
    }

    if (payload.op === 13) {
      const plainToken = payload.d?.plain_token;
      const eventTs = payload.d?.event_ts;
      if (
        typeof plainToken !== "string" ||
        typeof eventTs !== "string" ||
        !VALID_PLAIN_TOKEN.test(plainToken) ||
        !VALID_UNIX_TS.test(eventTs)
      ) {
        return { response: Response.json({ error: "Invalid validation payload" }, { status: 400 }) };
      }
      return {
        response: Response.json({
          plain_token: plainToken,
          signature: signValidationChallenge(creds.clientSecret, eventTs, plainToken),
        }),
      };
    }

    if (
      !signatureValid ||
      !VALID_UNIX_TS.test(timestamp!) ||
      Math.abs(nowSeconds() - Number(timestamp)) > MAX_WEBHOOK_SKEW_SECONDS
    ) {
      return { response: Response.json({ error: "Missing, expired or invalid signature" }, { status: 401 }) };
    }

    const ack = Response.json({ op: 12 });
    if (payload.op !== 0 || !payload.d) {
      return { response: ack };
    }

    const data = payload.d as unknown as QqMessageData;
    const messageId = typeof data.id === "string" ? data.id : "";
    if (!messageId) return { response: ack };
    // Dedup on the platform message ID (d.id) rather than the outer payload.id:
    // QQ docs state the same message may be redelivered (even with a new delivery ID),
    // and replyTokens/msg_seq are scoped to d.id anyway.
    const eventId = messageId;

    const attachments = Array.isArray(data.attachments)
      ? data.attachments
        .filter((item) => item && typeof item.url === "string")
        .map((item) => ({
          type: item.content_type?.startsWith("image/") ? "image" : "file",
          url: item.url!,
          ...(item.content_type ? { mimeType: item.content_type } : {}),
          ...(item.filename ? { fileName: item.filename } : {}),
          ...(typeof item.size === "number" ? { size: item.size } : {}),
          ...(typeof item.width === "number" ? { width: item.width } : {}),
          ...(typeof item.height === "number" ? { height: item.height } : {}),
        }))
      : [];

    const mentions = Array.isArray(data.mentions)
      ? data.mentions
        .filter((m) => m && (m.member_openid || m.id) && m.is_you !== true && m.scope !== "all")
        .map((m) => ({
          id: (m.member_openid || m.id)!,
          ...((m.member_nickname || m.username) ? { name: (m.member_nickname || m.username)! } : {}),
          ...(typeof m.bot === "boolean" ? { isBot: m.bot } : {}),
        }))
      : [];

    const sceneExt = parseSceneExt(data.message_scene?.ext);
    const replyTo = sceneExt.msg_idx || sceneExt.ref_msg_idx
      ? {
          ...(sceneExt.ref_msg_idx ? { refMsgIdx: sceneExt.ref_msg_idx } : {}),
          ...(sceneExt.msg_idx ? { msgIdx: sceneExt.msg_idx } : {}),
        }
      : undefined;

    if (payload.t === "C2C_MESSAGE_CREATE" && data.author?.user_openid) {
      return {
        response: ack,
        inbound: {
          eventId,
          scene: "c2c",
          messageId,
          sender: { id: data.author.user_openid },
          conversationId: data.author.user_openid,
          text: cleanText(data.content),
          attachments,
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(replyTo ? { replyTo } : {}),
          raw: buildRawMessagePayload(data),
          maxReplyMessages: QqAdapter.c2cMaxReplyMessages,
        },
      };
    }

    if (payload.t === "GROUP_AT_MESSAGE_CREATE" && data.group_openid && (data.author?.member_openid || data.author?.id)) {
      const senderId = data.author.member_openid || data.author.id!;
      return {
        response: ack,
        inbound: {
          eventId,
          scene: "group",
          messageId,
          sender: { id: senderId },
          conversationId: data.group_openid,
          // Preserve body mentions (e.g. `@张三`); only strip leading mention tokens matching our bot identity.
          text: stripLeadingGroupMention(data.content, data.mentions),
          attachments,
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(replyTo ? { replyTo } : {}),
          raw: buildRawMessagePayload(data),
          maxReplyMessages: this.maxReplyMessages,
        },
      };
    }

    return { response: ack };
  }

  async sendMessage(
    bot: BotRecord,
    target: DeliveryTarget,
    message: OutboundMessage,
    ctx: AdapterSendContext,
  ): Promise<AdapterSendResult> {
    if (message.type === "mediaGroup") {
      throw new PlatformApiError({
        platform: "qq", message: "Photo albums require a Telegram bot", retryable: false, deliveryState: "rejected",
      });
    }
    const creds = bot.credentials as QqCredentials;
    if (message.type === "text") {
      const isMarkdown = message.format === "markdown";
      // `suggest_prompt` is documented for C2C messages only; `is_wakeup` recall is C2C proactive only.
      const suggestPrompt = target.scene === "c2c" && message.suggestPrompts?.length
        ? message.suggestPrompts.map((text) => ({ text }))
        : undefined;
      const isWakeup = target.scene === "c2c" && !target.replyToMessageId && message.isWakeup === true;
      const res = await this.qqClient.sendMessage(creds, target.scene, target.conversationId, {
        msgType: isMarkdown ? 2 : 0,
        ...(!isMarkdown ? { content: message.text } : { markdown: { content: message.text } }),
        ...(suggestPrompt ? { suggestPrompt } : {}),
        ...(isWakeup ? { isWakeup: true } : {}),
        ...(!isWakeup && target.replyToMessageId ? { msgId: target.replyToMessageId } : {}),
        ...(target.msgSeq !== undefined ? { msgSeq: target.msgSeq } : {}),
        ...(message.extraBody ? { extraBody: message.extraBody } : {}),
      });
      return { messageId: res.id };
    }

    // Only fall back to text when media upload itself failed (nothing was sent to the user).
    // Once the message send request is dispatched, an error/timeout has unknown delivery state —
    // retrying via sendMessage here could duplicate the media (especially for proactive pushes).
    let fileInfo: string;
    try {
      fileInfo = await this.uploadMedia(creds, target, message, ctx);
    } catch (error) {
      if (message.fallbackText) {
        console.warn(
          "[gateway] QQ media upload failed, sending fallbackText:",
          error instanceof Error ? error.message : error,
        );
        const res = await this.qqClient.sendMessage(creds, target.scene, target.conversationId, {
          msgType: 0,
          content: message.fallbackText,
          ...(target.replyToMessageId ? { msgId: target.replyToMessageId } : {}),
          ...(target.msgSeq !== undefined ? { msgSeq: target.msgSeq } : {}),
        });
        return { messageId: res.id, fallbackUsed: true };
      }
      throw error;
    }

    const res = await this.qqClient.sendMessage(creds, target.scene, target.conversationId, {
      msgType: 7,
      media: { file_info: fileInfo },
      ...(message.text ? { content: message.text } : {}),
      ...(target.replyToMessageId ? { msgId: target.replyToMessageId } : {}),
      ...(target.msgSeq !== undefined ? { msgSeq: target.msgSeq } : {}),
      ...(message.extraBody ? { extraBody: message.extraBody } : {}),
    });
    return { messageId: res.id };
  }

  private async uploadMedia(
    creds: QqCredentials,
    target: DeliveryTarget,
    message: OutboundMediaMessage,
    ctx: AdapterSendContext,
  ): Promise<string> {
    const baseFileType: 1 | 2 | 3 | 4 =
      message.mediaType === "image" ? 1 : message.mediaType === "video" ? 2 : message.mediaType === "voice" ? 3 : 4;
    const softLimit = QQ_SOFT_LIMIT_BYTES[baseFileType];

    // File card media (zip, archives, etc.) and media above soft limits are uploaded as file_type=4
    // per official rich-media rules ("超过软限制降级为文件类型上传").
    const effectiveFileType = (size: number): 1 | 2 | 3 | 4 =>
      baseFileType !== 4 && size > softLimit ? 4 : baseFileType;

    const resolveFileName = (size: number, rawName: string | undefined, contentType: string): string => {
      const ft = effectiveFileType(size);
      const cleaned = rawName?.trim() ? rawName.trim().split(/[\\/]/).pop()! : "";
      if (cleaned) {
        if (extname(cleaned)) return cleaned;
        // Missing extension: derive from contentType (e.g. zip/png/mp4) so QQ cards and previews work.
        const derived = defaultBinaryFileName(ft, contentType).split(".").pop()!;
        return `${cleaned}.${derived}`;
      }
      // No fileName given: defaultBinaryFileName maps MIME to extension (application/zip -> media.zip)
      // with sensible defaults for image (image.png), video (video.mp4 fallback ext mp4), voice (mp3/silk), file (bin).
      return defaultBinaryFileName(ft, contentType);
    };

    if ("url" in message.media) {
      // Large/non-image media is unreliable via QQ URL pull (cross-border Cloudflare AMS routing drops
      // large HTTP/2 streams). Fetch it into gateway memory and push directly via chunked COS upload.
      const needsChunkedByType = message.mediaType === "file" || baseFileType !== 1;
      if (!needsChunkedByType) {
        try {
          return await this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
            fileType: baseFileType,
            url: message.media.url,
            ...(message.fileName ? { fileName: message.fileName } : {}),
          });
        } catch (error) {
          // Preserve the contract from #21: transient /files failures (timeout, 5xx, 429, 850012/850027/40093001)
          // on a Worker-supplied media.url surface 503 DELIVERY_RETRYABLE so the Worker can retry with the SAME
          // Idempotency-Key via the same transport (and never get masked by a gateway download failure).
          // Only explicit non-quota 4xx refusals of the URL itself (e.g. QQ cannot reach the URL / domain rejected)
          // fall back to gateway-download + chunked upload.
          if (error instanceof PlatformApiError) {
            const isNonQuotaClientRefusal = !error.retryable && error.status !== undefined && error.status >= 400 && error.status < 500 && error.platformCode !== 40093002;
            if (!isNonQuotaClientRefusal) throw error;
          }
          console.warn("[gateway] QQ URL media upload rejected for external URL, downloading and uploading via chunked flow:", error instanceof Error ? error.message : error);
        }
      }
      const { buffer, contentType, fileNameFromUrl } = await this.downloadRemoteMedia(message.media.url);
      const ft = effectiveFileType(buffer.byteLength);
      const resolvedName = message.fileName || fileNameFromUrl || defaultBinaryFileName(ft, contentType);
      return this.uploadBufferChunked(creds, target, ft, buffer, resolvedName);
    }

    const stored = await (ctx.workerId
      ? ctx.mediaStore.getForWorker(message.media.mediaId, ctx.workerId)
      : ctx.mediaStore.get(message.media.mediaId));
    if (!stored) {
      throw new Error("Media not found or expired");
    }

    const size = stored.buffer.byteLength;
    const fileType = effectiveFileType(size);
    const resolvedName = message.fileName || stored.meta.fileName || undefined;

    // Files (ZIP etc.) and anything above CHUNKED_UPLOAD_THRESHOLD_BYTES go straight to chunked upload:
    // avoids Cloudflare AMS detour when QQ pulls URLs, and avoids base64 850012 proxy errors.
    if (message.mediaType === "file" || size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
      return this.uploadBufferChunked(
        creds,
        target,
        fileType,
        stored.buffer,
        resolveFileName(size, resolvedName, stored.meta.contentType),
      );
    }

    if (ctx.publicBaseUrl) {
      const token = ctx.mediaStore.signDownloadToken(stored.meta.mediaId);
      const signedUrl = `${ctx.publicBaseUrl}/media/${token}`;
      try {
        return await this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
          fileType,
          url: signedUrl,
          ...(resolvedName ? { fileName: resolvedName } : {}),
        });
      } catch (error) {
        // Upload stage (srv_send_msg=false) never delivered a message to the user; safe to fall back
        // on transport/URL-fetch failures — never mask terminal business rejections (40093002 quota,
        // 850019 format unsupported, 850031 size limit).
        if (error instanceof PlatformApiError) {
          const code = typeof error.platformCode === "number" ? error.platformCode : undefined;
          const isUrlTransportError = code !== undefined && URL_PULL_TRANSPORT_FALLBACK_CODES.has(code);
          if (!error.retryable && !isUrlTransportError) throw error;
        }
        if (size > MAX_QQ_DIRECT_UPLOAD_BYTES) {
          console.warn("[gateway] QQ URL media upload failed for small file, retrying via chunked upload:", error instanceof Error ? error.message : error);
          return this.uploadBufferChunked(
            creds,
            target,
            fileType,
            stored.buffer,
            resolveFileName(size, resolvedName, stored.meta.contentType),
          );
        }
        console.warn("[gateway] QQ URL media upload failed, retrying with file_data:", error);
      }
    }

    if (size <= MAX_QQ_DIRECT_UPLOAD_BYTES) {
      const finalName = resolvedName || defaultBinaryFileName(fileType, stored.meta.contentType);
      try {
        return await this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
          fileType,
          fileData: stored.buffer.toString("base64"),
          fileName: finalName,
        });
      } catch (error) {
        // Only transport/proxy errors on file_data benefit from switching to chunked upload;
        // generic /files 5xx outages and terminal 4xx rejections must not be retried blindly.
        if (error instanceof PlatformApiError && error.platformCode === 850012) {
          return this.uploadBufferChunked(
            creds,
            target,
            fileType,
            stored.buffer,
            resolveFileName(size, resolvedName, stored.meta.contentType),
          );
        }
        throw error;
      }
    }

    // 1MiB < size <= 5MiB without publicBaseUrl (or above) -> chunked upload directly.
    return this.uploadBufferChunked(
      creds,
      target,
      fileType,
      stored.buffer,
      resolveFileName(size, resolvedName, stored.meta.contentType),
    );
  }

  private async uploadBufferChunked(
    creds: QqCredentials,
    target: DeliveryTarget,
    fileType: 1 | 2 | 3 | 4,
    buffer: Uint8Array,
    fileName: string,
  ): Promise<string> {
    try {
      return await this.qqClient.uploadFileChunked(
        creds,
        target.scene,
        target.conversationId,
        fileType,
        buffer,
        fileName,
      );
    } catch (error) {
      // Upload stage uses srv_send_msg=false and merge only produces file_info — NO message has been
      // sent to the user even on timeout. Ensure deliveryState is never "unknown" so the reply
      // coordinator never burns a msg_seq or caches a fake "maybe delivered" idempotency record.
      if (error instanceof PlatformApiError) {
        throw new PlatformApiError({
          platform: "qq",
          message: error.message,
          ...(error.status !== undefined ? { status: error.status } : {}),
          ...(error.platformCode !== undefined ? { platformCode: error.platformCode } : {}),
          retryable: error.retryable,
          deliveryState: "rejected",
          ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
          ...(error.traceId ? { traceId: error.traceId } : {}),
          cause: error,
        });
      }
      throw new PlatformApiError({
        platform: "qq",
        message: `QQ chunked media upload failed (no message sent): ${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        deliveryState: "rejected",
        cause: error,
      });
    }
  }

  private async downloadRemoteMedia(url: string): Promise<{ buffer: Uint8Array; contentType: string; fileNameFromUrl?: string }> {
    return this.qqClient.downloadMediaBuffer(url, MAX_CHUNKED_DOWNLOAD_BYTES, CHUNKED_DOWNLOAD_TIMEOUT_MS);
  }
}

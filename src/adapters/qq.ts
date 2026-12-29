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
const MAX_QQ_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024;

function defaultBinaryFileName(fileType: 1 | 2 | 3 | 4, contentType: string): string {
  const mimeExtMap: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp",
    "video/mp4": "mp4", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav",
    "audio/ogg": "ogg", "audio/silk": "silk", "application/pdf": "pdf",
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
    // Official mapping (富媒体消息概述): 1=image (png/jpg/gif/webp/bmp), 2=video (mp4), 3=voice (silk/mp3/wav/ogg), 4=file.
    const fileType: 1 | 2 | 3 | 4 = message.mediaType === "image" ? 1 : message.mediaType === "video" ? 2 : message.mediaType === "voice" ? 3 : 4;

    if ("url" in message.media) {
      return this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
        fileType,
        url: message.media.url,
        ...(message.fileName ? { fileName: message.fileName } : {}),
      });
    }

    const stored = ctx.workerId
      ? ctx.mediaStore.getForWorker(message.media.mediaId, ctx.workerId)
      : ctx.mediaStore.get(message.media.mediaId);
    if (!stored) {
      throw new Error("Media not found or expired");
    }

    if (ctx.publicBaseUrl) {
      const token = ctx.mediaStore.signDownloadToken(stored.meta.mediaId);
      const signedUrl = `${ctx.publicBaseUrl}/media/${token}`;
      try {
        return await this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
          fileType,
          url: signedUrl,
          ...(message.fileName || stored.meta.fileName ? { fileName: message.fileName || stored.meta.fileName! } : {}),
        });
      } catch (error) {
        if (stored.buffer.byteLength > MAX_QQ_DIRECT_UPLOAD_BYTES) {
          throw error;
        }
        console.warn("[gateway] QQ URL media upload failed, retrying with file_data:", error);
      }
    }

    if (stored.buffer.byteLength > MAX_QQ_DIRECT_UPLOAD_BYTES) {
      throw new Error("Media exceeds QQ 5MB direct upload limit and PUBLIC_BASE_URL is unavailable");
    }

    const resolvedName = message.fileName || stored.meta.fileName || defaultBinaryFileName(fileType, stored.meta.contentType);
    return this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
      fileType,
      fileData: stored.buffer.toString("base64"),
      ...(resolvedName ? { fileName: resolvedName } : {}),
    });
  }
}

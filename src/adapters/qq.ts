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
  author?: QqMessageAuthor;
  attachments?: Array<{ url?: string; content_type?: string; filename?: string }>;
}

function stripQqMentions(raw: string): string {
  return raw.replace(/<@!?\w+>/g, "").trim();
}

export class QqAdapter implements ChannelAdapter {
  readonly platform = "qq" as const;
  readonly maxReplyMessages = 5;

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
    const eventId = (typeof payload.id === "string" && payload.id) || messageId;
    if (!eventId || !messageId) return { response: ack };

    const attachments = Array.isArray(data.attachments)
      ? data.attachments
        .filter((item) => item && typeof item.url === "string")
        .map((item) => ({
          type: item.content_type?.startsWith("image/") ? "image" : "file",
          url: item.url,
          ...(item.content_type ? { mimeType: item.content_type } : {}),
          ...(item.filename ? { fileName: item.filename } : {}),
        }))
      : [];

    if (payload.t === "C2C_MESSAGE_CREATE" && data.author?.user_openid) {
      return {
        response: ack,
        inbound: {
          eventId,
          scene: "c2c",
          messageId,
          sender: { id: data.author.user_openid },
          conversationId: data.author.user_openid,
          text: stripQqMentions(data.content || ""),
          attachments,
          maxReplyMessages: this.maxReplyMessages,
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
          text: stripQqMentions(data.content || ""),
          attachments,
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
      const res = await this.qqClient.sendMessage(creds, target.scene, target.conversationId, {
        msgType: 0,
        content: message.text,
        ...(target.replyToMessageId ? { msgId: target.replyToMessageId } : {}),
        ...(target.msgSeq !== undefined ? { msgSeq: target.msgSeq } : {}),
      });
      return { messageId: res.id };
    }

    try {
      const fileInfo = await this.uploadMedia(creds, target, message, ctx);
      const res = await this.qqClient.sendMessage(creds, target.scene, target.conversationId, {
        msgType: 7,
        media: { file_info: fileInfo },
        ...(message.text ? { content: message.text } : {}),
        ...(target.replyToMessageId ? { msgId: target.replyToMessageId } : {}),
        ...(target.msgSeq !== undefined ? { msgSeq: target.msgSeq } : {}),
      });
      return { messageId: res.id };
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
  }

  private async uploadMedia(
    creds: QqCredentials,
    target: DeliveryTarget,
    message: OutboundMediaMessage,
    ctx: AdapterSendContext,
  ): Promise<string> {
    const fileType: 1 | 4 = message.mediaType === "file" ? 4 : 1;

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

    return this.qqClient.uploadFile(creds, target.scene, target.conversationId, {
      fileType,
      fileData: stored.buffer.toString("base64"),
      ...(message.fileName || stored.meta.fileName ? { fileName: message.fileName || stored.meta.fileName! } : {}),
    });
  }
}

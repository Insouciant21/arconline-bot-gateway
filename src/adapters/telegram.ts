import { constantTimeEqual } from "../crypto/aes.js";
import type { BotRecord } from "../db/repositories.js";
import type { BotCredentials, OutboundMediaMessage, OutboundMessage, TelegramCredentials } from "../protocol/types.js";
import type {
  AdapterSendContext,
  AdapterSendResult,
  AdapterWebhookResult,
  ChannelAdapter,
  DeliveryTarget,
  PlatformCommandEntry,
} from "./types.js";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 30_000;
const TELEGRAM_CAPTION_LIMIT = 1024;
const VALID_TG_WEBHOOK_SECRET = /^[A-Za-z0-9_-]{8,256}$/;

interface TelegramUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string; width: number; height: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string };
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

function normalizeTelegramText(
  raw: string,
  scene: "c2c" | "group",
  botUsername?: string,
): { ignore: boolean; text: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return { ignore: false, text: trimmed };
  // Handle Telegram's `/cmd@BotUsername` syntax on the leading command token.
  const match = trimmed.match(/^(\/[a-zA-Z0-9_]+)@([a-zA-Z0-9_]+)(\s[\s\S]*)?$/);
  if (!match) return { ignore: false, text: trimmed };
  const targetUser = match[2].toLowerCase();
  const ownUsername = botUsername?.toLowerCase().replace(/^@/, "");
  if (ownUsername) {
    if (targetUser !== ownUsername) {
      return { ignore: true, text: "" };
    }
    return { ignore: false, text: `${match[1]}${match[3] ?? ""}`.trim() };
  }
  // When botUsername is omitted in a group chat, do not guess ownership of an explicit @mention.
  if (scene === "group") {
    return { ignore: true, text: "" };
  }
  return { ignore: false, text: `${match[1]}${match[3] ?? ""}`.trim() };
}

function formatSenderName(user?: TelegramUser): string | undefined {
  if (!user) return undefined;
  const parts = [user.first_name, user.last_name].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : user.username;
}

function extensionForMime(mime: string): string {
  switch (mime) {
    case "image/png": return "png";
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    case "application/pdf": return "pdf";
    default: return "bin";
  }
}

export class TelegramAdapter implements ChannelAdapter {
  readonly platform = "telegram" as const;
  readonly maxReplyMessages = 20;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  validateCredentials(raw: unknown, existing?: BotCredentials): TelegramCredentials {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const prev = existing as TelegramCredentials | undefined;
    const botToken = typeof obj.botToken === "string" && obj.botToken.trim()
      ? obj.botToken.trim()
      : prev?.botToken ?? "";
    const webhookSecret = typeof obj.webhookSecret === "string" && obj.webhookSecret.trim()
      ? obj.webhookSecret.trim()
      : prev?.webhookSecret ?? "";
    const botUsernameRaw = typeof obj.botUsername === "string"
      ? obj.botUsername.trim().replace(/^@/, "")
      : prev?.botUsername;

    if (!botToken || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
      throw new Error("Telegram bot requires a valid botToken (e.g. 123456:ABC-DEF...)");
    }
    if (!webhookSecret || !VALID_TG_WEBHOOK_SECRET.test(webhookSecret)) {
      throw new Error("Telegram bot requires a webhookSecret (8-256 characters of A-Za-z0-9_-)");
    }
    return {
      botToken,
      webhookSecret,
      ...(botUsernameRaw ? { botUsername: botUsernameRaw } : {}),
    };
  }

  async handleWebhook(bot: BotRecord, req: Request): Promise<AdapterWebhookResult> {
    const creds = bot.credentials as TelegramCredentials;
    const providedSecret = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
    if (!providedSecret || !constantTimeEqual(providedSecret, creds.webhookSecret)) {
      return { response: Response.json({ error: "Invalid webhook secret" }, { status: 401 }) };
    }

    let update: TelegramUpdate;
    try {
      update = await req.json() as TelegramUpdate;
    } catch {
      return { response: Response.json({ error: "Invalid JSON" }, { status: 400 }) };
    }

    const ack = Response.json({ ok: true });
    const msg = update.message;
    if (!msg || typeof update.update_id !== "number" || !msg.chat || !msg.from) {
      return { response: ack };
    }

    if (msg.chat.type !== "private" && msg.chat.type !== "group" && msg.chat.type !== "supergroup") {
      return { response: ack };
    }

    const scene = msg.chat.type === "private" ? "c2c" : "group";
    const rawText = msg.text ?? msg.caption ?? "";
    const normalized = normalizeTelegramText(rawText, scene, creds.botUsername);
    if (normalized.ignore) {
      return { response: ack };
    }
    const text = normalized.text;

    const attachments: NonNullable<AdapterWebhookResult["inbound"]>["attachments"] = [];
    if (msg.document) {
      attachments.push({
        type: "file",
        ...(msg.document.mime_type ? { mimeType: msg.document.mime_type } : {}),
        ...(msg.document.file_name ? { fileName: msg.document.file_name } : {}),
      });
    } else if (msg.photo?.length) {
      attachments.push({ type: "image" });
    }

    return {
      response: ack,
      inbound: {
        eventId: `tg:${update.update_id}`,
        scene,
        messageId: String(msg.message_id),
        sender: {
          id: String(msg.from.id),
          ...(formatSenderName(msg.from) ? { name: formatSenderName(msg.from) } : {}),
          ...(msg.from.username ? { username: msg.from.username } : {}),
        },
        conversationId: String(msg.chat.id),
        text,
        attachments,
        maxReplyMessages: this.maxReplyMessages,
      },
    };
  }

  async sendMessage(
    bot: BotRecord,
    target: DeliveryTarget,
    message: OutboundMessage,
    ctx: AdapterSendContext,
  ): Promise<AdapterSendResult> {
    const creds = bot.credentials as TelegramCredentials;
    if (message.type === "text") {
      const sent = await this.sendText(creds, target, message.text);
      return { messageId: sent };
    }

    let sent: { messageId?: string; partial?: boolean };
    try {
      sent = await this.sendMedia(creds, target, message, ctx);
    } catch (error) {
      if (message.fallbackText) {
        const fb = await this.sendText(creds, target, message.fallbackText);
        return { messageId: fb, fallbackUsed: true };
      }
      throw error;
    }
    return {
      messageId: sent.messageId,
      ...(sent.partial ? { partial: true } : {}),
    };
  }

  async syncPlatformConfig(
    bot: BotRecord,
    options: { publicBaseUrl: string | null; commands: PlatformCommandEntry[] },
  ): Promise<{ webhookSynced: boolean; commandsSynced: number; detail?: string }> {
    const creds = bot.credentials as TelegramCredentials;
    let webhookSynced = false;
    if (options.publicBaseUrl) {
      await this.callJson(creds.botToken, "setWebhook", {
        url: `${options.publicBaseUrl}/webhooks/telegram/${encodeURIComponent(bot.id)}`,
        secret_token: creds.webhookSecret,
        allowed_updates: ["message"],
      });
      webhookSynced = true;
    }

    // Telegram menu commands only support 1-32 lowercase [a-z0-9_] characters.
    // Omit unsupported names (e.g. hyphenated commands) rather than rewriting them to unroutable aliases.
    const tgCommands = options.commands
      .map((item) => ({
        command: item.command.replace(/^\/+/, "").toLowerCase(),
        description: (item.description || item.command).slice(0, 256),
      }))
      .filter((item) => /^[a-z0-9_]{1,32}$/.test(item.command))
      .slice(0, 100);

    await this.callJson(creds.botToken, "setMyCommands", {
      commands: tgCommands,
    });

    return {
      webhookSynced,
      commandsSynced: tgCommands.length,
      ...(!webhookSynced ? { detail: "PUBLIC_BASE_URL 未配置，已跳过 setWebhook，仅同步命令菜单。" } : {}),
    };
  }

  private async sendText(creds: TelegramCredentials, target: DeliveryTarget, text: string): Promise<string | undefined> {
    const replyId = target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
      ? Number(target.replyToMessageId)
      : undefined;
    const result = await this.callJson<{ message_id?: number }>(creds.botToken, "sendMessage", {
      chat_id: target.conversationId,
      text,
      ...(replyId !== undefined
        ? { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } }
        : {}),
    });
    return result?.message_id !== undefined ? String(result.message_id) : undefined;
  }

  private async sendMedia(
    creds: TelegramCredentials,
    target: DeliveryTarget,
    message: OutboundMediaMessage,
    ctx: AdapterSendContext,
  ): Promise<{ messageId?: string; partial?: boolean }> {
    const method = message.mediaType === "file" ? "sendDocument" : "sendPhoto";
    const field = message.mediaType === "file" ? "document" : "photo";
    const caption = message.text && message.text.length <= TELEGRAM_CAPTION_LIMIT ? message.text : undefined;
    const overflowText = message.text && message.text.length > TELEGRAM_CAPTION_LIMIT ? message.text : undefined;
    const replyId = target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
      ? Number(target.replyToMessageId)
      : undefined;

    let sentId: string | undefined;

    if ("url" in message.media) {
      const res = await this.callJson<{ message_id?: number }>(creds.botToken, method, {
        chat_id: target.conversationId,
        [field]: message.media.url,
        ...(caption ? { caption } : {}),
        ...(replyId !== undefined
          ? { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } }
          : {}),
      });
      sentId = res?.message_id !== undefined ? String(res.message_id) : undefined;
    } else {
      const stored = ctx.workerId
        ? ctx.mediaStore.getForWorker(message.media.mediaId, ctx.workerId)
        : ctx.mediaStore.get(message.media.mediaId);
      if (!stored) {
        throw new Error("Media not found or expired");
      }
      const form = new FormData();
      form.set("chat_id", target.conversationId);
      if (caption) form.set("caption", caption);
      if (replyId !== undefined) {
        form.set("reply_parameters", JSON.stringify({ message_id: replyId, allow_sending_without_reply: true }));
      }
      const fileName = message.fileName || stored.meta.fileName || `media.${extensionForMime(stored.meta.contentType)}`;
      const blob = new Blob([new Uint8Array(stored.buffer)], { type: stored.meta.contentType });
      form.set(field, blob, fileName);
      const res = await this.callMultipart<{ message_id?: number }>(creds.botToken, method, form);
      sentId = res?.message_id !== undefined ? String(res.message_id) : undefined;
    }

    if (overflowText) {
      // Media was already delivered to Telegram; never bubble an overflow-text failure into
      // media fallback or a 502 retry that would send a duplicate photo.
      try {
        await this.sendText(creds, target, overflowText);
      } catch (error) {
        console.warn("[gateway] Telegram media delivered but overflow text send failed:", error);
        return { messageId: sentId, partial: true };
      }
    }
    return { messageId: sentId };
  }

  private async callJson<T>(botToken: string, method: string, body: unknown): Promise<T> {
    const response = await this.fetchImpl(`${TELEGRAM_API_BASE}/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    const payload = await response.json().catch(() => null) as TelegramApiResponse<T> | null;
    if (!response.ok || !payload?.ok) {
      throw new Error(`Telegram ${method} failed (${response.status}): ${payload?.description || "unknown error"}`);
    }
    return payload.result as T;
  }

  private async callMultipart<T>(botToken: string, method: string, form: FormData): Promise<T> {
    const response = await this.fetchImpl(`${TELEGRAM_API_BASE}/bot${botToken}/${method}`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    const payload = await response.json().catch(() => null) as TelegramApiResponse<T> | null;
    if (!response.ok || !payload?.ok) {
      throw new Error(`Telegram ${method} failed (${response.status}): ${payload?.description || "unknown error"}`);
    }
    return payload.result as T;
  }
}

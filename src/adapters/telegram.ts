import { constantTimeEqual } from "../crypto/aes.js";
import type { BotRecord } from "../db/repositories.js";
import { PlatformApiError } from "./errors.js";
import { pickAllowedExtra } from "./extrabody.js";
import { createMultipartBody, type MultipartAttachment } from "./multipart.js";
import {
  TELEGRAM_CAPTION_LIMIT,
  type BotCredentials,
  type OutboundMediaGroupMessage,
  type OutboundMediaMessage,
  type OutboundMessage,
  type TelegramCredentials,
} from "../protocol/types.js";
import type {
  AdapterSendContext,
  AdapterSendResult,
  AdapterWebhookResult,
  ChannelAdapter,
  DeliveryTarget,
  NormalizedInboundMessage,
  PlatformCommandEntry,
} from "./types.js";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 30_000;
const TELEGRAM_PHOTO_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

const TG_TEXT_RESERVED_KEYS = new Set([
  "chat_id", "text", "message_thread_id", "reply_parameters",
  "business_connection_id", "direct_messages_topic_id",
]);

const TG_MEDIA_RESERVED_KEYS = new Set([
  "chat_id", "photo", "video", "voice", "document", "caption", "message_thread_id", "reply_parameters",
  "business_connection_id", "direct_messages_topic_id",
]);
const TG_MEDIA_GROUP_RESERVED_KEYS = new Set([...TG_MEDIA_RESERVED_KEYS, "media", "text"]);

function mediaMethodAndField(mediaType: OutboundMediaMessage["mediaType"]): { method: string; field: string } {
  switch (mediaType) {
    case "image": return { method: "sendPhoto", field: "photo" };
    case "video": return { method: "sendVideo", field: "video" };
    case "voice": return { method: "sendVoice", field: "voice" };
    default: return { method: "sendDocument", field: "document" };
  }
}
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
  title?: string;
  username?: string;
}

interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string; width: number; height: number; file_size?: number }>;
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  video?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number; width?: number; height?: number };
  animation?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number; width?: number; height?: number };
  voice?: { file_id: string; mime_type?: string; file_size?: number };
  audio?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  sticker?: { file_id: string; emoji?: string; file_size?: number };
  video_note?: { file_id: string; length?: number; duration?: number; file_size?: number };
  reply_to_message?: TelegramMessage;
  new_chat_members?: unknown[];
  left_chat_member?: unknown;
  new_chat_title?: string;
  [key: string]: unknown;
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
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}

interface TelegramBotIdentity {
  id?: number;
  username?: string;
  active_usernames?: string[];
  can_read_all_group_messages?: boolean;
}


function normalizeTelegramText(
  raw: string,
  scene: "c2c" | "group",
  botUsernames?: string[],
): { ignore: boolean; text: string } {
  let trimmed = raw.trim();

  // Handle leading plain-text mention `@MyBot /cmd` or `@MyBot please do X` in groups.
  if (scene === "group") {
    const mentionPrefix = trimmed.match(/^@([A-Za-z0-9_]+)(\s+([\s\S]*))?$/);
    if (mentionPrefix) {
      const mentionedUser = mentionPrefix[1]!.toLowerCase();
      const known = (botUsernames ?? []).map((u) => u.toLowerCase());
      if (known.length > 0 && known.includes(mentionedUser)) {
        trimmed = (mentionPrefix[3] ?? "").trim();
        if (!trimmed) return { ignore: false, text: "" };
      } else if (known.length === 0) {
        return { ignore: true, text: "" };
      } else {
        // Explicitly addressed to a different account: ignore.
        return { ignore: true, text: "" };
      }
    }
  }

  if (!trimmed.startsWith("/")) return { ignore: false, text: trimmed };
  // Handle Telegram's `/cmd@BotUsername` syntax on the leading command token.
  const match = trimmed.match(/^(\/[a-zA-Z0-9_]+)@([a-zA-Z0-9_]+)(\s[\s\S]*)?$/);
  if (!match) return { ignore: false, text: trimmed };
  const targetUser = match[2]!.toLowerCase();
  // Telegram usernames are 5-32 chars; conservatively accept 3-32 for @cmd@ suffixes and never strip
  // malformed addressing (e.g. `/start@ab` or 33+ chars) into bare `/start`.
  if (!/^[a-z0-9_]{3,32}$/.test(targetUser)) {
    return { ignore: false, text: trimmed };
  }
  const ownUsernames = (botUsernames ?? []).map((u) => u.toLowerCase().replace(/^@/, ""));
  if (ownUsernames.length > 0) {
    if (!ownUsernames.includes(targetUser)) {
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

const TG_SERVICE_EVENT_FIELDS = [
  "new_chat_members",
  "left_chat_member",
  "new_chat_title",
  "new_chat_photo",
  "delete_chat_photo",
  "group_chat_created",
  "supergroup_chat_created",
  "channel_chat_created",
  "message_auto_delete_timer_changed",
  "migrate_to_chat_id",
  "migrate_from_chat_id",
  "pinned_message",
  "proximity_alert_triggered",
  "forum_topic_created",
  "forum_topic_edited",
  "forum_topic_closed",
  "forum_topic_reopened",
  "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
];

/**
 * True only for messages that carry no user-authored content (admin/service events with no text/caption
 * and no media/sticker). Pure content messages (video, voice, animation, sticker, audio, file, photo...)
 * return false and are passed through to Workers with full `raw` payload.
 */
function isServiceOnlyMessage(msg: TelegramMessage): boolean {
  if (typeof msg.text === "string" || typeof msg.caption === "string") return false;
  if (TG_SERVICE_EVENT_FIELDS.some((key) => msg[key] !== undefined)) return true;
  return !(
    msg.document ||
    (msg.photo && msg.photo.length > 0) ||
    msg.video ||
    msg.animation ||
    msg.voice ||
    msg.audio ||
    msg.sticker ||
    msg.video_note ||
    msg.contact ||
    msg.location ||
    msg.poll ||
    msg.venue ||
    msg.dice ||
    msg.game ||
    msg.invoice ||
    msg.paid_media ||
    msg.giveaway ||
    msg.story ||
    msg.checklist ||
    msg.suggested_post
  );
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
    case "video/mp4": return "mp4";
    case "audio/mpeg": return "mp3";
    case "audio/ogg": return "ogg";
    case "audio/opus": return "opus";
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
    const tokenChanged = Boolean(prev?.botToken && prev.botToken !== botToken);
    const submittedUsername = typeof obj.botUsername === "string"
      ? obj.botUsername.trim().replace(/^@/, "")
      : undefined;
    let botUsernameRaw: string | undefined;
    if (tokenChanged) {
      // Keep a newly typed username, but ignore an unchanged username merely pre-filled by an edit form.
      const unchangedPrefill = Boolean(
        submittedUsername && prev?.botUsername && submittedUsername.toLowerCase() === prev.botUsername.toLowerCase(),
      );
      botUsernameRaw = !submittedUsername || unchangedPrefill ? undefined : submittedUsername;
    } else {
      botUsernameRaw = submittedUsername !== undefined ? submittedUsername || undefined : prev?.botUsername;
    }
    const prevUsernames = tokenChanged ? undefined : prev?.botUsernames;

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
      ...(prevUsernames && prevUsernames.length > 0 ? { botUsernames: prevUsernames } : {}),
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
    if (!msg || typeof update.update_id !== "number" || !msg.chat || (!msg.from && !msg.sender_chat)) {
      return { response: ack };
    }

    if (msg.chat.type !== "private" && msg.chat.type !== "group" && msg.chat.type !== "supergroup") {
      return { response: ack };
    }

    // Ignore group admin service events without user text/caption (join/leave/title/pin etc.),
    // while allowing pure content messages (video, voice, sticker, animation, etc.) through to Workers.
    if (isServiceOnlyMessage(msg)) {
      return { response: ack };
    }

    const botUsernames: string[] = [];
    if (creds.botUsername) botUsernames.push(creds.botUsername);
    for (const u of creds.botUsernames ?? []) {
      if (u && !botUsernames.some((existing) => existing.toLowerCase() === u.toLowerCase())) botUsernames.push(u);
    }

    const scene = msg.chat.type === "private" ? "c2c" : "group";
    const rawText = msg.text ?? msg.caption ?? "";
    const normalized = normalizeTelegramText(rawText, scene, botUsernames);
    if (normalized.ignore) {
      return { response: ack };
    }

    const attachments: NonNullable<AdapterWebhookResult["inbound"]>["attachments"] = [];
    // Telegram sends animations with BOTH `animation` and a compatibility `document`:
    // prefer `animation` so Workers can tell it apart from a regular file.
    if (msg.animation) {
      attachments.push({
        type: "animation",
        ...(msg.animation.mime_type ? { mimeType: msg.animation.mime_type } : {}),
        ...(msg.animation.file_name ? { fileName: msg.animation.file_name } : {}),
        ...(typeof msg.animation.file_size === "number" ? { size: msg.animation.file_size } : {}),
      });
    } else if (msg.document) {
      attachments.push({
        type: "file",
        ...(msg.document.mime_type ? { mimeType: msg.document.mime_type } : {}),
        ...(msg.document.file_name ? { fileName: msg.document.file_name } : {}),
        ...(typeof msg.document.file_size === "number" ? { size: msg.document.file_size } : {}),
      });
    } else if (msg.video) {
      attachments.push({
        type: "video",
        ...(msg.video.mime_type ? { mimeType: msg.video.mime_type } : {}),
        ...(msg.video.file_name ? { fileName: msg.video.file_name } : {}),
        ...(typeof msg.video.file_size === "number" ? { size: msg.video.file_size } : {}),
      });
    } else if (msg.voice) {
      attachments.push({
        type: "voice",
        ...(msg.voice.mime_type ? { mimeType: msg.voice.mime_type } : {}),
        ...(typeof msg.voice.file_size === "number" ? { size: msg.voice.file_size } : {}),
      });
    } else if (msg.audio) {
      attachments.push({
        type: "audio",
        ...(msg.audio.mime_type ? { mimeType: msg.audio.mime_type } : {}),
        ...(msg.audio.file_name ? { fileName: msg.audio.file_name } : {}),
        ...(typeof msg.audio.file_size === "number" ? { size: msg.audio.file_size } : {}),
      });
    } else if (msg.video_note) {
      attachments.push({
        type: "video_note",
        ...(typeof msg.video_note.file_size === "number" ? { size: msg.video_note.file_size } : {}),
      });
    } else if (msg.sticker) {
      attachments.push({
        type: "sticker",
        ...(typeof msg.sticker.file_size === "number" ? { size: msg.sticker.file_size } : {}),
      });
    } else if (msg.photo?.length) {
      attachments.push({ type: "image" });
    }

    const text = normalized.text;
    // Drop empty-text results that have no attachments and no raw user-content payload
    // (e.g. user sent ONLY "@Bot" in a group which got stripped to empty text).
    const rawHasRichContent = Boolean(
      msg.video || msg.voice || msg.animation || msg.audio || msg.sticker || msg.video_note ||
      msg.document || (msg.photo && msg.photo.length > 0) || msg.contact || msg.location ||
      msg.poll || msg.venue || msg.dice || msg.game || msg.invoice || msg.paid_media ||
      msg.giveaway || msg.story || msg.checklist || msg.suggested_post || msg.reply_to_message,
    );
    if (!text && attachments.length === 0 && !rawHasRichContent) {
      return { response: ack };
    }

    // Prefer real human `from` when present; when `sender_chat` is present alongside a Telegram
    // service placeholder `from` (GroupAnonymousBot 1087968824, Channel 136817688, Telegram 777000)
    // or the chat itself, surface chat identity with kind="chat" so Workers never bind to a fake user ID.
    const SERVICE_PLACEHOLDER_USER_IDS = new Set([1087968824, 136817688, 777000]);
    const useSenderChat = Boolean(msg.sender_chat) && (
      !msg.from ||
      SERVICE_PLACEHOLDER_USER_IDS.has(msg.from.id) ||
      String(msg.from.id) === String(msg.sender_chat!.id)
    );
    const sender: NormalizedInboundMessage["sender"] = useSenderChat
      ? {
          id: String(msg.sender_chat!.id),
          kind: "chat",
          ...(msg.sender_chat!.title ? { name: msg.sender_chat!.title } : {}),
          ...(msg.sender_chat!.username ? { username: msg.sender_chat!.username } : {}),
        }
      : {
          id: String(msg.from!.id),
          ...(formatSenderName(msg.from) ? { name: formatSenderName(msg.from) } : {}),
          ...(msg.from!.username ? { username: msg.from!.username } : {}),
        };

    return {
      response: ack,
      inbound: {
        eventId: `tg:${update.update_id}`,
        scene,
        messageId: String(msg.message_id),
        sender,
        conversationId: String(msg.chat.id),
        // Only treat `message_thread_id` as a topic target when Telegram marks it as a topic message
        // (forum supergroups and private chats with forum topic mode enabled). Regular reply-thread IDs
        // in non-forum groups must not be forwarded as topic targets.
        ...(msg.is_topic_message === true && typeof msg.message_thread_id === "number" && msg.message_thread_id > 0
          ? { threadId: msg.message_thread_id }
          : {}),
        text,
        attachments,
        raw: msg as unknown as Record<string, unknown>,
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
      const sent = await this.sendText(creds, target, message.text, message.extraBody);
      return { messageId: sent };
    }
    if (message.type === "mediaGroup") return this.sendMediaGroup(creds, target, message, ctx);

    let sent: { messageId?: string; partial?: boolean };
    try {
      sent = await this.sendMedia(creds, target, message, ctx);
    } catch (error) {
      // Only send fallbackText when Telegram explicitly rejected the media message
      // (guaranteed not delivered). Never fall back on network timeouts, 5xx or 429 throttles
      // where delivery may have succeeded or would compete with a rate-limit window.
      const safeToFallback = error instanceof PlatformApiError &&
        error.deliveryState === "rejected" &&
        !error.retryable &&
        error.status !== 403; // 403 = bot blocked / kicked: do not push text to an opted-out user.
      if (message.fallbackText && safeToFallback) {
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
    options: {
      publicBaseUrl: string | null;
      commands: PlatformCommandEntry[];
      sceneCommands?: Partial<Record<"c2c" | "group", PlatformCommandEntry[]>>;
    },
  ): Promise<{
    webhookSynced: boolean;
    commandsSynced: number;
    detail?: string;
    updatedCredentials?: TelegramCredentials;
    privacyEnabled?: boolean;
  }> {
    const creds = bot.credentials as TelegramCredentials;
    const details: string[] = [];
    if (!options.publicBaseUrl) {
      details.push("PUBLIC_BASE_URL 未配置，已跳过 setWebhook，仅同步命令菜单。");
    }

    // 1. Resolve real bot identity via getMe (fills missing botUsername, keeps botUsernames list).
    let updatedCredentials: TelegramCredentials | undefined;
    let privacyEnabled: boolean | undefined;
    try {
      const me = await this.callJson<TelegramBotIdentity>(creds.botToken, "getMe", {});
      if (me && typeof me === "object") {
        if (typeof me.can_read_all_group_messages === "boolean") {
          privacyEnabled = !me.can_read_all_group_messages;
          if (privacyEnabled) {
            details.push("注意：Bot 当前开启了 Privacy Mode（未开启「接收群内所有消息」），群里的普通文本消息不会推送给网关；若需群聊 default/自然语言交互，请在 @BotFather 关闭 Privacy Mode 或赋予管理员权限。");
          }
        }
        if (typeof me.username === "string" && me.username) {
          const mainUsername = me.username.replace(/^@/, "");
          const usernames = [mainUsername, ...(me.active_usernames ?? [])]
            .map((u) => u.replace(/^@/, ""))
            .filter((u, idx, arr) => u && arr.findIndex((x) => x.toLowerCase() === u.toLowerCase()) === idx);
          if (creds.botUsername && creds.botUsername.toLowerCase() !== mainUsername.toLowerCase()) {
            details.push(`配置的 botUsername "${creds.botUsername}" 与 getMe 实际用户名 "${mainUsername}" 不一致，已自动更正。`);
          }
          // Rebuild without spreading `creds.botUsernames` so removed active_usernames don't linger.
          const baseCreds: TelegramCredentials = { botToken: creds.botToken, webhookSecret: creds.webhookSecret };
          updatedCredentials = {
            ...baseCreds,
            botUsername: mainUsername,
            ...(usernames.length > 1 ? { botUsernames: usernames } : {}),
          };
        }
      }
    } catch (error) {
      details.push(`getMe 获取 Bot 信息失败（已跳过用户名回填）：${error instanceof Error ? error.message : String(error)}`);
    }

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
    const toTgCommands = (list: PlatformCommandEntry[]) => list
      .map((item) => ({
        command: item.command.replace(/^\/+/, "").toLowerCase(),
        description: (item.description || item.command).slice(0, 256),
      }))
      .filter((item) => /^[a-z0-9_]{1,32}$/.test(item.command))
      .slice(0, 100);

    const merged = toTgCommands(options.commands);
    const privateCommands = options.sceneCommands?.c2c ? toTgCommands(options.sceneCommands.c2c) : merged;
    const groupCommands = options.sceneCommands?.group ? toTgCommands(options.sceneCommands.group) : merged;

    // Set default (backwards-compatible menu) and per-scope menus so c2c-only commands
    // don't appear in group chat menus.
    await this.callJson(creds.botToken, "setMyCommands", { commands: privateCommands });
    await this.callJson(creds.botToken, "setMyCommands", {
      commands: groupCommands,
      scope: { type: "all_group_chats" },
    });
    await this.callJson(creds.botToken, "setMyCommands", {
      commands: privateCommands,
      scope: { type: "all_private_chats" },
    });

    const distinctSentCommands = new Set([...privateCommands, ...groupCommands].map((c) => c.command));
    return {
      webhookSynced,
      commandsSynced: distinctSentCommands.size,
      ...(details.length > 0 ? { detail: details.join(" ") } : {}),
      ...(updatedCredentials ? { updatedCredentials } : {}),
      ...(privacyEnabled !== undefined ? { privacyEnabled } : {}),
    };
  }

  private async sendText(
    creds: TelegramCredentials,
    target: DeliveryTarget,
    text: string,
    extraBody?: Record<string, unknown>,
  ): Promise<string | undefined> {
    const replyId = target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
      ? Number(target.replyToMessageId)
      : undefined;
    const extra = pickAllowedExtra(extraBody, TG_TEXT_RESERVED_KEYS);
    const result = await this.callJson<{ message_id?: number }>(creds.botToken, "sendMessage", {
      ...extra,
      chat_id: target.conversationId,
      ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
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
    const { method, field } = mediaMethodAndField(message.mediaType);
    const extra = pickAllowedExtra(message.extraBody, TG_MEDIA_RESERVED_KEYS);
    const caption = message.text && message.text.length <= TELEGRAM_CAPTION_LIMIT ? message.text : undefined;
    const overflowText = message.text && message.text.length > TELEGRAM_CAPTION_LIMIT ? message.text : undefined;
    const replyId = target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
      ? Number(target.replyToMessageId)
      : undefined;

    let sentId: string | undefined;

    if ("url" in message.media) {
      const res = await this.callJson<{ message_id?: number }>(creds.botToken, method, {
        ...extra,
        chat_id: target.conversationId,
        ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
        [field]: message.media.url,
        ...(caption ? { caption } : {}),
        ...(replyId !== undefined
          ? { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } }
          : {}),
      });
      sentId = res?.message_id !== undefined ? String(res.message_id) : undefined;
    } else {
      const stored = await ctx.mediaStore.openAttachment(message.media.mediaId, ctx.workerId || undefined);
      if (!stored) {
        throw new Error("Media not found or expired");
      }
      try {
        const fields = {
          ...extra,
          chat_id: target.conversationId,
          ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
          ...(caption ? { caption } : {}),
          ...(replyId !== undefined ? { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } } : {}),
        };
        const fileName = message.fileName || stored.meta.fileName || `media.${extensionForMime(stored.meta.contentType)}`;
        const res = await this.callMultipart<{ message_id?: number }>(creds.botToken, method, fields, [
          { name: field, fileName, attachment: stored },
        ]);
        sentId = res?.message_id !== undefined ? String(res.message_id) : undefined;
      } finally {
        await stored.release();
      }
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

  private async sendMediaGroup(
    creds: TelegramCredentials,
    target: DeliveryTarget,
    message: OutboundMediaGroupMessage,
    ctx: AdapterSendContext,
  ): Promise<AdapterSendResult> {
    const replyId = target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
      ? Number(target.replyToMessageId)
      : undefined;
    const fields = {
      ...pickAllowedExtra(message.extraBody, TG_MEDIA_GROUP_RESERVED_KEYS),
      chat_id: target.conversationId,
      ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
      ...(replyId !== undefined ? { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } } : {}),
    };
    const uploads: MultipartAttachment[] = [];
    try {
      const media: Array<{ type: "photo"; media: string; caption?: string }> = [];
      for (const [index, source] of message.media.entries()) {
        let reference: string;
        if ("url" in source) {
          reference = source.url;
        } else {
          const stored = ctx.workerId && await ctx.mediaStore.openAttachment(source.mediaId, ctx.workerId, (meta) => {
            if (!meta.contentType.startsWith("image/")) throw new Error("An album attachment must be an image");
            if (meta.size > TELEGRAM_PHOTO_UPLOAD_LIMIT_BYTES) throw new Error("An album photo exceeds 10 MiB");
          });
          if (!stored) throw new Error("Album photo not found or expired");
          const part = `album_photo_${index}`;
          const fileName = stored.meta.fileName || `photo.${extensionForMime(stored.meta.contentType)}`;
          uploads.push({ name: part, fileName, attachment: stored });
          reference = `attach://${part}`;
        }
        media.push({ type: "photo", media: reference, ...(index === 0 && message.text ? { caption: message.text } : {}) });
      }

      type SentPhoto = { message_id: number };
      const sent = uploads.length
        ? await this.callMultipart<SentPhoto[]>(creds.botToken, "sendMediaGroup", { ...fields, media }, uploads)
        : await this.callJson<SentPhoto[]>(creds.botToken, "sendMediaGroup", { ...fields, media });
      if (!Array.isArray(sent) || sent.length !== media.length ||
        !sent.every((photo) => Number.isSafeInteger(photo?.message_id) && photo.message_id >= 0)) {
        throw new PlatformApiError({
          platform: "telegram", message: "Telegram sendMediaGroup returned an incomplete result",
          retryable: false, deliveryState: "unknown",
        });
      }
      const messageIds = sent.map((photo) => String(photo.message_id));
      return { messageId: messageIds[0], messageIds };
    } finally {
      await Promise.all(uploads.map(({ attachment }) => attachment.release()));
    }
  }

  private async callJson<T>(botToken: string, method: string, body: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${TELEGRAM_API_BASE}/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
    } catch (error) {
      throw new PlatformApiError({
        platform: "telegram",
        message: `Telegram ${method} network/timeout error (delivery state unknown): ${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
        deliveryState: "unknown",
        cause: error,
      });
    }
    return this.parseResponse<T>(response, method);
  }

  private async callMultipart<T>(
    botToken: string,
    method: string,
    fields: Record<string, unknown>,
    files: MultipartAttachment[],
  ): Promise<T> {
    const multipartFields = new Map<string, string>();
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      multipartFields.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    const multipart = createMultipartBody(multipartFields, files);
    let response: Response;
    try {
      response = await this.fetchImpl(`${TELEGRAM_API_BASE}/bot${botToken}/${method}`, {
        method: "POST",
        ...multipart,
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
    } catch (error) {
      throw new PlatformApiError({
        platform: "telegram",
        message: `Telegram ${method} network/timeout error (delivery state unknown): ${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
        deliveryState: "unknown",
        cause: error,
      });
    }
    return this.parseResponse<T>(response, method);
  }

  private async parseResponse<T>(response: Response, method: string): Promise<T> {
    const payload = await response.json().catch(() => null) as TelegramApiResponse<T> | null;
    if (response.ok && payload?.ok === true) {
      return payload.result as T;
    }

    const status = payload?.error_code ?? response.status;
    const description = payload?.description || `unknown error`;
    const retryAfter = payload?.parameters?.retry_after;
    const migrateToChatId = payload?.parameters?.migrate_to_chat_id;

    // 429 Too Many Requests: explicitly rejected by Telegram before processing.
    if (status === 429 || response.status === 429) {
      throw new PlatformApiError({
        platform: "telegram",
        message: `Telegram ${method} rate limited (429): ${description}`,
        status: 429,
        platformCode: 429,
        retryable: true,
        deliveryState: "rejected",
        retryAfterSeconds: retryAfter ?? 1,
      });
    }

    // 5xx or non-JSON gateway responses: Telegram may have processed it upstream -> unknown.
    if (response.status >= 500 || status >= 500 || !payload || (response.ok && (payload.ok !== false || status < 400))) {
      throw new PlatformApiError({
        platform: "telegram",
        message: `Telegram ${method} failed (${response.status}): ${description}`,
        status: response.status,
        platformCode: status,
        retryable: false,
        deliveryState: "unknown",
      });
    }

    // Explicit 4xx API rejection (400/401/403/404...): definitely not delivered.
    throw new PlatformApiError({
      platform: "telegram",
      message: `Telegram ${method} failed (${status}): ${description}`,
      status,
      platformCode: status,
      retryable: false,
      deliveryState: "rejected",
      ...(migrateToChatId !== undefined ? { migrateToChatId } : {}),
    });
  }
}

export type Platform = "qq" | "telegram";
export type Scene = "c2c" | "group" | "channel" | "channelDm";
export type InboundMode = "commands" | "default" | "exclusive" | "disabled";

export const VALID_PLATFORMS = new Set<Platform>(["qq", "telegram"]);
export const VALID_SCENES = new Set<Scene>(["c2c", "group", "channel", "channelDm"]);
export function supportsScene(platform: Platform, scene: Scene): boolean {
  return platform === "qq" || scene !== "channelDm";
}
export const VALID_INBOUND_MODES = new Set<InboundMode>(["commands", "default", "exclusive", "disabled"]);

export const SUBSCRIBABLE_EVENTS = ["message.edited", "interaction.created", "conversation.updated"] as const;
export type InboundEventType = "message.created" | typeof SUBSCRIBABLE_EVENTS[number];

export interface QqCredentials {
  appId: string;
  clientSecret: string;
  extendedReplyGroups?: string[];
  useWebSocket?: boolean;
  webSocketIntents?: number;
}

export interface TelegramCredentials {
  botToken: string;
  webhookSecret: string;
  botUsername?: string;
  /** Additional usernames for a bot (e.g. Bot API 10.5 active_usernames); populated by getMe sync. */
  botUsernames?: string[];
}

export type BotCredentials = QqCredentials | TelegramCredentials;

export interface WorkerCommandSpec {
  name: string;
  aliases?: string[];
  description?: string;
  usage?: string;
  scenes?: Scene[];
}

export interface WorkerManifest {
  name?: string;
  description?: string;
  namespace?: string;
  commands: WorkerCommandSpec[];
  events?: Array<typeof SUBSCRIBABLE_EVENTS[number]>;
  /**
   * Deep-link prefixes for Telegram `/start <payload>` (allowed chars: A-Za-z0-9_-).
   * `/start <prefix>_<token>` (or `<prefix>-<token>`) routes to the matching Worker
   * instead of the gateway's local `/start` help message.
   */
  startPrefixes?: string[];
}

export interface OutboundTextMessage {
  type: "text";
  text: string;
  /**
   * Extra platform-native fields merged into the underlying send-message request body (pass-through).
   * Telegram: e.g. `parse_mode`, `entities`, `reply_markup`, `link_preview_options`, `disable_notification`.
   * QQ: e.g. `keyboard`, `message_reference`.
   * Gateway-owned routing/quota/content keys (`chat_id`, `msg_type`, `msg_id`, `msg_seq`, `event_id`,
   * `is_wakeup`, `content`, `markdown`, `media`, `suggest_prompt`, `text`, `caption`, `message_thread_id`,
   * `reply_parameters`) can never be overridden via `extraBody`.
   */
  extraBody?: Record<string, unknown>;
  /** `"markdown"` requests native Markdown rendering where supported (QQ `msg_type=2`).
   *  Adapters on platforms without compatible native Markdown send `text` as plain text. */
  format?: "plain" | "markdown";
  verifyImageResources?: boolean;
  /** QQ C2C native quick-reply suggestions (`suggest_prompt`): 1-3 non-empty items, <=20 code points each.
   *  Ignored by adapters/scenes that do not support suggestions. */
  suggestPrompts?: string[];
  /** QQ C2C interaction recall (`is_wakeup: true`) for proactive messages only. Mutually exclusive with
   *  `msg_id` on QQ, so passive replies never forward it and media fallback text never consumes recall quota. */
  isWakeup?: boolean;
}

export type OutboundMediaType = "image" | "video" | "voice" | "file" | "audio" | "animation" | "sticker" | "videoNote";
export type OutboundMediaSource = { mediaId: string } | { url: string } | { fileId: string };
export const TELEGRAM_CAPTION_LIMIT = 1024;

export interface OutboundMediaMessage {
  type: "media";
  mediaType: OutboundMediaType;
  media: OutboundMediaSource;
  text?: string;
  fallbackText?: string;
  fileName?: string;
  /**
   * Extra platform-native fields merged into the send-media request (and multipart form for uploads):
   * Telegram: e.g. `duration`, `width`, `height`, `cover` (for `sendVideo`: a Telegram `file_id` or HTTP URL string),
   * `supports_streaming`, `reply_markup`, `caption_entities`. Uploading separate companion files via `attach://...` (e.g. a local `thumbnail` file) is not modeled.
   * QQ: e.g. `keyboard`, `message_reference`.
   * Gateway-owned keys (`chat_id`, `msg_type`, `msg_id`, `msg_seq`, `event_id`, `media`, `msg_type` media fields,
   * `text`, `caption`, `message_thread_id`, `reply_parameters`) are never overridden by `extraBody`.
   */
  extraBody?: Record<string, unknown>;
}

export interface OutboundMediaGroupMessage {
  type: "mediaGroup";
  media: Array<OutboundMediaSource & { mediaType?: "image" | "video" | "audio" | "file"; text?: string }>;
  text?: string;
  extraBody?: Record<string, unknown>;
}

export interface OutboundCardMessage {
  type: "card";
  title: string;
  description: string;
  url: string;
  imageUrl: string;
}

export interface OutboundTypingMessage {
  type: "typing";
  durationSeconds?: number;
}

export interface OutboundStreamMessage {
  type: "stream";
  index: number;
  text: string;
  format?: "plain" | "markdown";
  final?: true;
}

export type OutboundMessage = OutboundTextMessage | OutboundMediaMessage | OutboundMediaGroupMessage | OutboundCardMessage | OutboundTypingMessage | OutboundStreamMessage;

export function replyMessageCount(message: OutboundMessage): number {
  if (message.type === "mediaGroup") return message.media.length;
  return message.type === "stream" && message.index > 0 ? 0 : 1;
}

export interface PendingNoticeSpec {
  delayMs: number;
  message: OutboundMessage;
}

export type WorkerEventResponse =
  | { action: "ignore" }
  | { action: "reply"; messages: OutboundMessage[]; delivery?: "private" }
  | { action: "defer"; pendingNotice?: PendingNoticeSpec };

export interface CanonicalEventEnvelope {
  version: 1;
  deliveryId: string;
  timestamp: string;
  bot: {
    id: string;
    platform: Platform;
  };
  event: {
    type: InboundEventType;
    scene: Scene;
    messageId: string;
    sender: {
      id: string;
      name?: string;
      username?: string;
      kind?: "user" | "chat";
    };
    conversation: {
      id: string;
      /** Forum topic ID (Telegram `message_thread_id` when `is_topic_message` is true). */
      threadId?: number;
    };
    text: string;
    command: {
      name: string;
      args: string[];
      rawArgs: string;
      matchedRoute: string;
    } | null;
    attachments: Array<{
      type: string;
      url?: string;
      fileId?: string;
      mimeType?: string;
      fileName?: string;
      size?: number;
      width?: number;
      height?: number;
    }>;
    mentions?: Array<{
      id: string;
      name?: string;
      isBot?: boolean;
    }>;
    replyTo?: {
      refMsgIdx?: string;
      msgIdx?: string;
    };
    /** Verbatim platform message payload (`d` for QQ, `message` for Telegram) for lossless pass-through.
     *  QQ `message_scene.ext` is filtered to remove `auth_token=...` entries. */
    raw?: Record<string, unknown>;
    platformEvent?: string;
    interaction?: { id: string; data: string; buttonId?: string };
  };
  reply: {
    endpoint: string;
    token: string;
    expiresAt: string;
    maxMessages: number;
    canReply?: false;
  };
}

export interface ReplyTokenPayload {
  v: 1;
  sessionId: string;
  botId: string;
  platform: Platform;
  workerId: string;
  scene: Scene;
  conversationId: string;
  senderId: string;
  replyToMessageId: string;
  platformEventId?: string;
  privateReplyUserId?: string;
  fileIds?: string[];
  canReply?: false;
  exp: number;
  maxMessages: number;
  traceId?: string;
  /** Forum topic ID for replies targeting a specific Telegram forum topic. */
  threadId?: number;
}

const VALID_CMD_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_ALIAS = /^\/?[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_START_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/;

export function validateStartPrefixes(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!VALID_START_PREFIX.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export function normalizeCommandToken(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/^\/+/, "");
  return VALID_CMD_NAME.test(trimmed) ? trimmed : null;
}

export function normalizePrefix(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim().toLowerCase().replace(/^\/+/, "");
  if (!trimmed) return null;
  if (!VALID_CMD_NAME.test(trimmed)) return null;
  return `/${trimmed}`;
}

export function parseScenes(raw: unknown, fallback: Scene[] = ["c2c"]): Scene[] {
  if (!Array.isArray(raw)) return fallback;
  const seen = new Set<Scene>();
  for (const item of raw) {
    if (typeof item === "string" && VALID_SCENES.has(item as Scene)) {
      seen.add(item as Scene);
    }
  }
  return seen.size > 0 ? [...seen] : [];
}

export function validateManifest(raw: unknown): WorkerManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const commandsRaw = Array.isArray(obj.commands) ? obj.commands : [];
  const commands: WorkerCommandSpec[] = [];
  const seen = new Set<string>();

  for (const item of commandsRaw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? normalizeCommandToken(rec.name) : null;
    if (!name || seen.has(name)) continue;
    seen.add(name);

    const aliases: string[] = [];
    if (Array.isArray(rec.aliases)) {
      const aliasSeen = new Set<string>();
      for (const a of rec.aliases) {
        if (typeof a !== "string") continue;
        const t = a.trim().toLowerCase();
        if (!VALID_ALIAS.test(t)) continue;
        const normalized = t.startsWith("/") ? t : `/${t}`;
        if (!aliasSeen.has(normalized)) {
          aliasSeen.add(normalized);
          aliases.push(normalized);
        }
      }
    }

    let scenes: Scene[] | undefined;
    if (rec.scenes !== undefined) {
      // Explicit `scenes` must contain supported scenes; never silently widen
      // an empty or misspelled list (e.g. ["private"]) to "all scenes".
      if (!Array.isArray(rec.scenes) || rec.scenes.length === 0) return null;
      scenes = parseScenes(rec.scenes, []);
      if (scenes.length !== rec.scenes.length) return null;
    }
    commands.push({
      name,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(typeof rec.description === "string" && rec.description.trim()
        ? { description: rec.description.trim().slice(0, 200) }
        : {}),
      ...(typeof rec.usage === "string" && rec.usage.trim()
        ? { usage: rec.usage.trim().slice(0, 120) }
        : {}),
      ...(scenes ? { scenes } : {}),
    });
  }

  const namespace = typeof obj.namespace === "string" ? normalizeCommandToken(obj.namespace) ?? undefined : undefined;
  const startPrefixes = validateStartPrefixes(obj.startPrefixes);
  const events = SUBSCRIBABLE_EVENTS.filter((event) => Array.isArray(obj.events) && obj.events.includes(event));
  return {
    ...(typeof obj.name === "string" && obj.name.trim() ? { name: obj.name.trim().slice(0, 64) } : {}),
    ...(typeof obj.description === "string" && obj.description.trim()
      ? { description: obj.description.trim().slice(0, 240) }
      : {}),
    ...(namespace ? { namespace } : {}),
    commands,
    ...(events.length ? { events } : {}),
    ...(startPrefixes && startPrefixes.length > 0 ? { startPrefixes } : {}),
  };
}

const INVALID_EXTRABODY_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_EXTRABODY_JSON_BYTES = 32_768;
const EXTRA_BODY_TEXT_ENCODER = new TextEncoder();

/** Validate and copy a plain-object `extraBody` payload (max 32 KiB UTF-8 JSON bytes, safe keys only). */
export function validateExtraBody(raw: unknown): Record<string, unknown> | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (INVALID_EXTRABODY_KEYS.has(key)) return null;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key)) return null;
    out[key] = (raw as Record<string, unknown>)[key];
  }
  if (EXTRA_BODY_TEXT_ENCODER.encode(JSON.stringify(out)).byteLength > MAX_EXTRABODY_JSON_BYTES) return null;
  return out;
}

function validateMediaSource(raw: unknown): OutboundMediaSource | null {
  if (!raw || typeof raw !== "object") return null;
  const { mediaId, url } = raw as Record<string, unknown>;
  if (typeof mediaId === "string" && /^[a-zA-Z0-9_-]{8,128}$/.test(mediaId.trim())) {
    return { mediaId: mediaId.trim() };
  }
  const fileId = (raw as Record<string, unknown>).fileId;
  if (typeof fileId === "string" && /^[A-Za-z0-9_=-]{1,1024}$/.test(fileId)) return { fileId };
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? { url: parsed.toString() } : null;
  } catch {
    return null;
  }
}

export function validateOutboundMessage(raw: unknown): OutboundMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === "typing") {
    const seconds = obj.durationSeconds;
    if (seconds === undefined) return { type: "typing" };
    return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 60
      ? { type: "typing", durationSeconds: seconds } : null;
  }
  if (obj.type === "stream") {
    const { index, text, format, final } = obj;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index > 10_000 ||
      typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 64 * 1024 ||
      (format !== undefined && format !== "plain" && format !== "markdown") ||
      (final !== undefined && typeof final !== "boolean")) return null;
    return { type: "stream", index, text, ...(format ? { format } : {}), ...(final ? { final: true } : {}) };
  }
  if (obj.type === "card") {
    const { title, description, url, imageUrl } = obj;
    const validUrl = (value: unknown): value is string => typeof value === "string" && value.length <= 1024 &&
      URL.parse(value)?.protocol === "https:" && !URL.parse(value)?.username && !URL.parse(value)?.password;
    if (typeof title !== "string" || !title.trim() || Array.from(title).length > 50 ||
      typeof description !== "string" || !description.trim() || Array.from(description).length > 200 ||
      !validUrl(url) || !validUrl(imageUrl)) return null;
    return { type: "card", title, description, url, imageUrl };
  }
  if (obj.type === "text") {
    if (typeof obj.text !== "string" || !obj.text.trim()) return null;
    if (obj.format !== undefined && obj.format !== "plain" && obj.format !== "markdown") return null;
    if (obj.isWakeup !== undefined && typeof obj.isWakeup !== "boolean") return null;
    if (obj.verifyImageResources !== undefined && (typeof obj.verifyImageResources !== "boolean" || obj.format !== "markdown")) return null;
    let suggestPrompts: string[] | undefined;
    if (obj.suggestPrompts !== undefined) {
      if (!Array.isArray(obj.suggestPrompts) || obj.suggestPrompts.length === 0 || obj.suggestPrompts.length > 3) return null;
      suggestPrompts = [];
      for (const item of obj.suggestPrompts) {
        if (typeof item !== "string") return null;
        const trimmed = item.trim();
        const len = Array.from(trimmed).length;
        if (len === 0 || len > 20) return null;
        suggestPrompts.push(trimmed);
      }
    }
    const extraBody = validateExtraBody(obj.extraBody);
    if (extraBody === null) return null;
    return {
      type: "text",
      text: obj.text,
      ...(extraBody && Object.keys(extraBody).length > 0 ? { extraBody } : {}),
      ...(obj.format === "markdown" ? { format: "markdown" as const } : {}),
      ...(obj.verifyImageResources === true ? { verifyImageResources: true } : {}),
      ...(obj.isWakeup === true ? { isWakeup: true } : {}),
      ...(suggestPrompts ? { suggestPrompts } : {}),
    };
  }
  if (obj.type === "media") {
    const mediaType =
      obj.mediaType === "image" || obj.mediaType === "video" || obj.mediaType === "voice" || obj.mediaType === "file" ||
      obj.mediaType === "audio" || obj.mediaType === "animation" || obj.mediaType === "sticker" || obj.mediaType === "videoNote"
        ? obj.mediaType
        : null;
    if (!mediaType) return null;
    const media = validateMediaSource(obj.media);
    if (!media) return null;
    const extraBody = validateExtraBody(obj.extraBody);
    if (extraBody === null) return null;
    return {
      type: "media",
      mediaType,
      media,
      ...(typeof obj.text === "string" && obj.text.length > 0 ? { text: obj.text } : {}),
      ...(typeof obj.fallbackText === "string" && obj.fallbackText.trim().length > 0 ? { fallbackText: obj.fallbackText } : {}),
      ...(typeof obj.fileName === "string" && obj.fileName.trim().length > 0 ? { fileName: obj.fileName.trim().slice(0, 120) } : {}),
      ...(extraBody && Object.keys(extraBody).length > 0 ? { extraBody } : {}),
    };
  }
  if (obj.type === "mediaGroup") {
    if (!Array.isArray(obj.media) || obj.media.length < 2 || obj.media.length > 10) return null;
    const media: OutboundMediaGroupMessage["media"] = [];
    for (const item of obj.media) {
      const source = validateMediaSource(item);
      if (!source) return null;
      const { mediaType, text } = item as Record<string, unknown>;
      if (mediaType !== undefined && mediaType !== "image" && mediaType !== "video" && mediaType !== "audio" && mediaType !== "file") return null;
      if (text !== undefined && (typeof text !== "string" || text.length > 2 * TELEGRAM_CAPTION_LIMIT || Array.from(text).length > TELEGRAM_CAPTION_LIMIT)) return null;
      media.push({ ...source, ...(mediaType ? { mediaType } : {}), ...(text ? { text } : {}) });
    }
    if (["audio", "file"].some((type) => media.some((item) => item.mediaType === type) && !media.every((item) => item.mediaType === type))) return null;
    const text = obj.text;
    if (text !== undefined && (typeof text !== "string" || text.length > 2 * TELEGRAM_CAPTION_LIMIT ||
      Array.from(text).length > TELEGRAM_CAPTION_LIMIT)) return null;
    const extraBody = validateExtraBody(obj.extraBody);
    if (extraBody === null) return null;
    return {
      type: "mediaGroup",
      media,
      ...(text ? { text } : {}),
      ...(extraBody && Object.keys(extraBody).length > 0 ? { extraBody } : {}),
    };
  }
  return null;
}

export function validateWorkerEventResponse(
  status: number,
  raw: unknown,
  maxMessages = 5,
): WorkerEventResponse | null {
  if (status === 204) return { action: "ignore" };
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.action === "ignore") return { action: "ignore" };
  const cap = Math.max(1, maxMessages);
  if (obj.action === "reply") {
    if (obj.delivery !== undefined && obj.delivery !== "private") return null;
    if (!Array.isArray(obj.messages) || obj.messages.length === 0 || obj.messages.length > cap) return null;
    const messages: OutboundMessage[] = [];
    let count = 0;
    for (const item of obj.messages) {
      const msg = validateOutboundMessage(item);
      if (!msg || msg.type === "stream") return null;
      count += replyMessageCount(msg);
      if (count > cap) return null;
      messages.push(msg);
    }
    return { action: "reply", messages, ...(obj.delivery === "private" ? { delivery: "private" } : {}) };
  }
  if (obj.action === "defer") {
    if (obj.pendingNotice === undefined || obj.pendingNotice === null) {
      return { action: "defer" };
    }
    if (typeof obj.pendingNotice !== "object") return null;
    const noticeObj = obj.pendingNotice as Record<string, unknown>;
    const delayMsRaw = Number(noticeObj.delayMs);
    const delayMs = Number.isFinite(delayMsRaw) ? Math.min(Math.max(Math.round(delayMsRaw), 250), 30_000) : 2500;
    const message = validateOutboundMessage(noticeObj.message);
    if (!message || message.type === "stream" || replyMessageCount(message) > cap) return null;
    return { action: "defer", pendingNotice: { delayMs, message } };
  }
  return null;
}

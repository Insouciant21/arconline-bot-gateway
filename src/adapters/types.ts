import type { BotRecord } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { ActionTarget, PlatformAction } from "../protocol/actions.js";
import type { BotCredentials, InboundEventType, OutboundMessage, Platform, Scene } from "../protocol/types.js";

export interface NormalizedInboundMessage {
  eventId: string;
  type?: InboundEventType;
  platformEvent?: string;
  interaction?: { id: string; data: string; buttonId?: string };
  platformEventId?: string;
  privateReplyUserId?: string;
  replyTtlMs?: number;
  replyExpiresAt?: number;
  canReply?: false;
  scene: Scene;
  messageId: string;
  sender: {
    id: string;
    name?: string;
    username?: string;
    /** "user" (default) for a real user, "chat" for anonymous admin / linked-channel posts. */
    kind?: "user" | "chat";
  };
  conversationId: string;
  /** Forum topic ID (Telegram `message_thread_id` when the message is in a forum topic). */
  threadId?: number;
  text: string;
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
  /** Verbatim platform message object (`payload.d` for QQ, `update.message` for Telegram) passed through
   *  for Workers that need fields not modelled by the canonical envelope (e.g. `msg_elements` quoted
   *  content, `entities` text_link URLs, `reply_to_message`, native attachment file_ids).
   *  For QQ, `message_scene.ext` entries carrying `auth_token` are stripped to avoid leaking platform
   *  context credentials; all other fields are unmodified. */
  raw?: Record<string, unknown>;
  maxReplyMessages: number;
}

export interface AdapterWebhookResult {
  response: Response;
  inbound?: NormalizedInboundMessage;
  acknowledge?: () => Promise<unknown>;
}

export interface DeliveryTarget {
  scene: Scene;
  conversationId: string;
  replyToMessageId?: string;
  platformEventId?: string;
  msgSeq?: number;
  streamMessageId?: string;
  /** Forum topic ID (Telegram `message_thread_id` for forum supergroups / topic-mode chats). */
  threadId?: number;
}

export interface AdapterSendContext {
  workerId?: string;
  publicBaseUrl: string | null;
  mediaStore: MediaStore;
}

export interface AdapterSendResult {
  messageId?: string;
  messageIds?: string[];
  referenceId?: string;
  fallbackUsed?: boolean;
  partial?: boolean;
  /** Internal flag set by ReplyCoordinator when a queued notice decides not to send at execution time. */
  noticeSkipped?: boolean;
}

export interface PlatformCommandEntry {
  command: string;
  description: string;
}

export interface ChannelAdapter {
  readonly platform: Platform;
  readonly maxReplyMessages: number;

  validateCredentials(raw: unknown, existing?: BotCredentials): BotCredentials;

  handleWebhook(bot: BotRecord, req: Request, nowSeconds: () => number): Promise<AdapterWebhookResult>;

  sendMessage(
    bot: BotRecord,
    target: DeliveryTarget,
    message: OutboundMessage,
    ctx: AdapterSendContext,
  ): Promise<AdapterSendResult>;

  resolveTargetId?(bot: BotRecord, target: ActionTarget): Promise<string>;
  downloadFile?(bot: BotRecord, fileId: string, signal: AbortSignal): Promise<Response>;
  performAction?(bot: BotRecord, action: PlatformAction, ctx: AdapterSendContext): Promise<unknown>;

  syncPlatformConfig?(
    bot: BotRecord,
    options: {
      publicBaseUrl: string | null;
      commands: PlatformCommandEntry[];
      sceneCommands?: Partial<Record<Scene, PlatformCommandEntry[]>>;
    },
  ): Promise<{
    webhookSynced: boolean;
    commandsSynced: number;
    detail?: string;
    updatedCredentials?: BotCredentials;
    privacyEnabled?: boolean;
  }>;
}

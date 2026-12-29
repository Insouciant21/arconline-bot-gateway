import type { BotRecord } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { BotCredentials, OutboundMessage, Platform, Scene } from "../protocol/types.js";

export interface NormalizedInboundMessage {
  eventId: string;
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
  maxReplyMessages: number;
}

export interface AdapterWebhookResult {
  response: Response;
  inbound?: NormalizedInboundMessage;
}

export interface DeliveryTarget {
  scene: Scene;
  conversationId: string;
  replyToMessageId?: string;
  msgSeq?: number;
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

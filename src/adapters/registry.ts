import type { RequestMonitor } from "../core/request-monitor.js";
import type { BotRecord, GatewayRepository } from "../db/repositories.js";
import { replyMessageCount, type Platform } from "../protocol/types.js";
import { bindCallbackButtons, bindCallbackMarkup } from "./callbacks.js";
import { unsupportedCapability } from "./errors.js";
import type { PlatformAction } from "../protocol/actions.js";
import type { AdapterSendContext, ChannelAdapter } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<Platform, ChannelAdapter>();

  constructor(private readonly requestMonitor: RequestMonitor, private readonly repo?: GatewayRepository) {}

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  performAction(bot: BotRecord, action: PlatformAction, context: AdapterSendContext) {
    const adapter = this.get(bot.platform);
    return this.requestMonitor.observe({
      kind: "platform", operation: action.action, botId: bot.id, platform: bot.platform, workerId: context.workerId,
      ...("scene" in action ? { scene: action.scene } : {}),
    }, async (record) => {
      if (!adapter.performAction) throw unsupportedCapability(bot.platform, "This platform does not support actions");
      let outgoing = action;
      const { workerId } = context;
      const repo = this.repo;
      if (workerId && repo && bot.platform === "telegram" && "messageId" in action) {
        const bind = (data: string) => repo.createCallbackRoute({ botId: bot.id, workerId, scene: action.scene,
          conversationId: action.targetId, messageId: action.messageId, data });
        if (action.action === "editMedia") {
          outgoing = { ...action, message: { ...action.message, extraBody: bindCallbackMarkup(action.message.extraBody, bot.platform, bind) } };
        } else if (action.action === "editText" || action.action === "editCaption" || action.action === "editKeyboard") {
          outgoing = { ...action, extraBody: bindCallbackMarkup(action.extraBody, bot.platform, bind) };
        }
      }
      const result = await adapter.performAction(bot, outgoing, context);
      if (result && typeof result === "object" && "partial" in result && result.partial === true) record.outcome = "partial";
      return result;
    });
  }

  get(platform: Platform): ChannelAdapter {
    const adapter = this.adapters.get(platform);
    if (!adapter) {
      throw new Error(`Unsupported platform adapter: ${platform}`);
    }
    return adapter;
  }

  sendMessage(...args: Parameters<ChannelAdapter["sendMessage"]>) {
    const [bot, target, message, context] = args;
    const { workerId } = context;
    return this.requestMonitor.observe({
      kind: "platform",
      operation: `sendMessage (${message.type === "media" ? message.mediaType : message.type})`,
      botId: bot.id,
      platform: bot.platform,
      scene: target.scene,
      messageCount: replyMessageCount(message),
      ...(message.type === "mediaGroup" ? { attachmentCount: message.media.length }
        : message.type === "media" ? { attachmentCount: 1 } : {}),
      ...(workerId ? { workerId } : {}),
    }, async (record) => {
      const repo = this.repo;
      const outgoing = workerId && repo ? bindCallbackButtons(message, bot.platform, (data) =>
        repo.createCallbackRoute({ botId: bot.id, workerId, scene: target.scene, conversationId: target.conversationId,
          data, threadId: target.threadId === 1 ? undefined : target.threadId })) : message;
      const result = await this.get(bot.platform).sendMessage(bot, target, outgoing, context);
      if (result.fallbackUsed) record.outcome = "fallback";
      else if (result.partial) record.outcome = "partial";
      return result;
    });
  }

  has(platform: string): platform is Platform {
    return this.adapters.has(platform as Platform);
  }

  listPlatforms(): Platform[] {
    return [...this.adapters.keys()];
  }
}

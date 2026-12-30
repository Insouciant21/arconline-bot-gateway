import type { RequestMonitor } from "../core/request-monitor.js";
import { replyMessageCount, type Platform } from "../protocol/types.js";
import type { ChannelAdapter } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<Platform, ChannelAdapter>();

  constructor(private readonly requestMonitor: RequestMonitor) {}

  register(adapter: ChannelAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  get(platform: Platform): ChannelAdapter {
    const adapter = this.adapters.get(platform);
    if (!adapter) {
      throw new Error(`Unsupported platform adapter: ${platform}`);
    }
    return adapter;
  }

  sendMessage(...args: Parameters<ChannelAdapter["sendMessage"]>) {
    const [bot, target, message, { workerId }] = args;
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
      const result = await this.get(bot.platform).sendMessage(...args);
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

import type { Platform } from "../protocol/types.js";
import type { ChannelAdapter } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<Platform, ChannelAdapter>();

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

  has(platform: string): platform is Platform {
    return this.adapters.has(platform as Platform);
  }

  listPlatforms(): Platform[] {
    return [...this.adapters.keys()];
  }
}

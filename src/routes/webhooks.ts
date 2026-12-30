import { Hono } from "hono";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { RequestMonitor } from "../core/request-monitor.js";
import type { GatewayRouter } from "../core/router.js";
import type { GatewayRepository } from "../db/repositories.js";
import type { BotRecord } from "../db/repositories.js";
import type { AdapterWebhookResult } from "../adapters/types.js";

interface WebhookRoutesDeps {
  repo: GatewayRepository;
  adapters: AdapterRegistry;
  acceptEvent: (bot: BotRecord, result: AdapterWebhookResult) => void;
  requestMonitor: RequestMonitor;
  trackWebhookTask?: (task: Promise<unknown>) => void;
  isShuttingDown?: () => boolean;
  nowSeconds?: () => number;
}

export function acceptPlatformEvent(deps: { repo: GatewayRepository; router: GatewayRouter; requestMonitor: RequestMonitor; schedule: (task: Promise<void>) => void },
  bot: BotRecord, result: AdapterWebhookResult) {
  const inbound = result.inbound;
  if (!inbound) return;
  const { scene, attachments } = inbound;
  if (!deps.repo.recordWebhookEvent(bot.id, inbound.eventId)) {
    deps.requestMonitor.tag({ scene, code: "WEBHOOK_DUPLICATE", outcome: "skipped" });
    return;
  }
  deps.requestMonitor.tag({ scene, attachmentCount: attachments.length, code: "WEBHOOK_ACCEPTED" });
  if (result.acknowledge) {
    const acknowledge = result.acknowledge;
    deps.schedule(deps.requestMonitor.observe({ kind: "platform", operation: "acknowledgeInteraction", botId: bot.id, scene,
      platform: bot.platform }, async () => { await acknowledge(); }).catch(() => {}));
  }
  deps.schedule(deps.router.handleInboundMessage(bot, inbound));
}

export function createWebhookRoutes(deps: WebhookRoutesDeps) {
  const routes = new Hono();
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  routes.post("/webhooks/:platform/:botId", async (c) => {
    const platform = c.req.param("platform");
    const botId = c.req.param("botId");

    if (!deps.adapters.has(platform)) {
      deps.requestMonitor.tag({ code: "WEBHOOK_UNSUPPORTED_PLATFORM" });
      return c.json({ error: "Unsupported platform" }, 404);
    }

    const bot = deps.repo.getBot(botId);
    if (!bot || !bot.enabled || bot.platform !== platform) {
      deps.requestMonitor.tag({ platform, code: "BOT_UNAVAILABLE" });
      return c.json({ error: "Bot not found" }, 404);
    }
    deps.requestMonitor.tag({ botId: bot.id, platform: bot.platform });

    const adapter = deps.adapters.get(platform);

    const shutdownResponse = () => {
      deps.requestMonitor.tag({ code: "GATEWAY_DRAINING" });
      const headers = new Headers({ "content-type": "application/json", "retry-after": "10" });
      return new Response(JSON.stringify({ error: "Gateway is shutting down, please retry shortly" }), {
        status: 503,
        headers,
      });
    };

    if (deps.isShuttingDown?.()) {
      return shutdownResponse();
    }

    const handle = async (): Promise<Response> => {
      const result = await adapter.handleWebhook(bot, c.req.raw, nowSeconds);
      // Body upload / JSON parsing may still be in progress when SIGTERM arrives and passes middleware.
      // Re-check synchronously right before touching webhook_events. Because there is no `await` between
      // this check and `schedule(...)`, recordWebhookEvent + task registration happen atomically with
      // respect to beginDrain() on the single JS thread.
      if (deps.isShuttingDown?.()) {
        return shutdownResponse();
      }

      if (result.inbound) {
        deps.acceptEvent(bot, result);
      } else if (result.response.status === 401) {
        deps.requestMonitor.tag({ code: "WEBHOOK_AUTH_FAILED" });
      } else if (result.response.status === 400) {
        deps.requestMonitor.tag({ code: "WEBHOOK_INVALID_PAYLOAD" });
      } else if (result.response.ok) {
        deps.requestMonitor.tag({ code: "WEBHOOK_ACK_ONLY", outcome: "skipped" });
      }

      return result.response;
    };

    const pending = handle();
    deps.trackWebhookTask?.(pending);
    return pending;
  });

  return routes;
}

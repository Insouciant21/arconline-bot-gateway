import { Hono } from "hono";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { RequestMonitor } from "../core/request-monitor.js";
import type { GatewayRouter } from "../core/router.js";
import type { GatewayRepository } from "../db/repositories.js";

interface WebhookRoutesDeps {
  repo: GatewayRepository;
  adapters: AdapterRegistry;
  router: GatewayRouter;
  requestMonitor: RequestMonitor;
  scheduleBackground?: (task: Promise<void>) => void;
  trackWebhookTask?: (task: Promise<unknown>) => void;
  isShuttingDown?: () => boolean;
  nowSeconds?: () => number;
}

export function createWebhookRoutes(deps: WebhookRoutesDeps) {
  const routes = new Hono();
  const schedule = deps.scheduleBackground ?? ((task) => {
    queueMicrotask(() => {
      void task.catch((err) => console.error("[gateway] background inbound handling failed:", err));
    });
  });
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
        const { scene, attachments } = result.inbound;
        if (deps.repo.recordWebhookEvent(bot.id, result.inbound.eventId)) {
          deps.requestMonitor.tag({ scene, attachmentCount: attachments.length, code: "WEBHOOK_ACCEPTED" });
          schedule(deps.router.handleInboundMessage(bot, result.inbound));
        } else {
          deps.requestMonitor.tag({ scene, code: "WEBHOOK_DUPLICATE", outcome: "skipped" });
        }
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

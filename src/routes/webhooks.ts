import { Hono } from "hono";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { GatewayRouter } from "../core/router.js";
import type { GatewayRepository } from "../db/repositories.js";

interface WebhookRoutesDeps {
  repo: GatewayRepository;
  adapters: AdapterRegistry;
  router: GatewayRouter;
  scheduleBackground?: (task: Promise<void>) => void;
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
      return c.json({ error: "Unsupported platform" }, 404);
    }

    const bot = deps.repo.getBot(botId);
    if (!bot || !bot.enabled || bot.platform !== platform) {
      return c.json({ error: "Bot not found" }, 404);
    }

    const adapter = deps.adapters.get(platform);
    const result = await adapter.handleWebhook(bot, c.req.raw, nowSeconds);

    if (result.inbound) {
      if (deps.repo.recordWebhookEvent(bot.id, result.inbound.eventId)) {
        schedule(deps.router.handleInboundMessage(bot, result.inbound));
      }
    }

    return result.response;
  });

  return routes;
}

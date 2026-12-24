import { Hono } from "hono";
import type { WorkersBridgeClient } from "../bridge/workers-client.js";
import type { GatewayRepository } from "../db/repositories.js";
import type { MediaProxySigner } from "../render/media-proxy.js";

export function createMediaRoutes(deps: {
  repo: GatewayRepository;
  bridge: WorkersBridgeClient;
  mediaSigner: MediaProxySigner;
}) {
  const router = new Hono();

  router.get("/qq/media/:token", async (c) => {
    const token = c.req.param("token");
    const verified = deps.mediaSigner.verify(token);
    if (!verified) {
      return c.json({ error: "Invalid or expired media token" }, 401);
    }
    const instance = deps.repo.getInstance(verified.instanceId);
    if (!instance || !instance.enabled) {
      return c.json({ error: "Instance not found" }, 404);
    }
    try {
      const media = await deps.bridge.fetchMedia(instance, verified.key);
      const headers = new Headers({
        "content-type": media.headers.get("content-type") || "application/octet-stream",
        "cache-control": "private, no-store",
      });
      const length = media.headers.get("content-length");
      if (length && !media.headers.has("content-encoding")) headers.set("content-length", length);
      return new Response(media.body, { headers });
    } catch {
      return c.json({ error: "Upstream media unavailable" }, 502);
    }
  });

  return router;
}

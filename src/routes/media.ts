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
      const method = c.req.method === "HEAD" ? "HEAD" : "GET";
      const media = await deps.bridge.fetchMedia(instance, verified.key, method, c.req.raw.signal);
      const headers = new Headers({
        "content-type": media.headers.get("content-type") || "application/octet-stream",
        "cache-control": "private, no-store",
      });
      const length = media.headers.get("content-length");
      if (length && !media.headers.has("content-encoding")) headers.set("content-length", length);
      if (method === "HEAD") {
        await media.body?.cancel().catch(() => {});
        return new Response(null, { headers });
      }
      if (!media.body) throw new Error("Missing upstream body");
      const reader = media.body.getReader();
      const first = await reader.read();
      if (first.done) throw new Error("Empty upstream image");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first.value);
        },
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return new Response(stream, { headers });
    } catch {
      return c.json({ error: "Upstream media unavailable" }, 502);
    }
  });

  return router;
}

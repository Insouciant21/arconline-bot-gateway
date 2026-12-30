import { Hono, type Context } from "hono";
import type { RequestMonitor } from "../core/request-monitor.js";
import type { MediaStore } from "../media/store.js";

export function createMediaRoutes(deps: { mediaStore: MediaStore; requestMonitor: RequestMonitor }) {
  const router = new Hono();

  const handle = async (c: Context<{}, "/media/:token">) => {
    const token = c.req.param("token");
    const verified = deps.mediaStore.verifyDownloadToken(token);
    if (!verified) {
      deps.requestMonitor.tag({ code: "MEDIA_TOKEN_INVALID" });
      return c.json({ error: "Invalid or expired media token" }, 401);
    }
    const stored = await deps.mediaStore.openDownload(verified.mediaId, c.req.method === "HEAD");
    if (!stored) {
      deps.requestMonitor.tag({ code: "MEDIA_NOT_FOUND" });
      return c.json({ error: "Media expired or not found" }, 404);
    }
    deps.requestMonitor.tag({
      workerId: stored.meta.workerId, mediaBytes: stored.meta.size, mediaType: stored.meta.contentType,
    });
    const headers = new Headers({
      "content-type": stored.meta.contentType,
      "content-length": String(stored.meta.size),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    return new Response(stored.body, { status: 200, headers });
  };

  router.get("/media/:token", handle);
  router.on("HEAD", "/media/:token", handle);

  return router;
}

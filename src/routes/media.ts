import { Hono } from "hono";
import type { MediaStore } from "../media/store.js";

export function createMediaRoutes(deps: { mediaStore: MediaStore }) {
  const router = new Hono();

  const handle = (c: { req: { param: (k: string) => string; method: string }; json: (b: unknown, s?: number) => Response }) => {
    const token = c.req.param("token");
    const verified = deps.mediaStore.verifyDownloadToken(token);
    if (!verified) {
      return c.json({ error: "Invalid or expired media token" }, 401);
    }
    const stored = deps.mediaStore.get(verified.mediaId);
    if (!stored) {
      return c.json({ error: "Media expired or not found" }, 404);
    }
    const headers = new Headers({
      "content-type": stored.meta.contentType,
      "content-length": String(stored.meta.size),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    if (c.req.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return new Response(new Uint8Array(stored.buffer), { status: 200, headers });
  };

  router.get("/media/:token", handle);
  router.on("HEAD", "/media/:token", handle);

  return router;
}

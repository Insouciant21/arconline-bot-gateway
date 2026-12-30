import { dirname, resolve } from "node:path";
import { parseAccessConfig, type AccessConfig } from "./auth/access.js";

export interface GatewayConfig {
  port: number;
  host: string;
  publicBaseUrl: string | null;
  adminSecret: string;
  masterKey: string;
  mediaSigningKey: string;
  dbPath: string;
  mediaDir: string | null;
  mediaTtlMs: number;
  mediaMaxBytes: number;
  mediaMaxTotalBytes?: number;
  markdownImageHost?: { baseUrl: string; token: string };
  workerTimeoutMs: number;
  allowPrivateWorkerUrls: boolean;
  /** When set, /admin authenticates exclusively via Cloudflare Access (password login disabled). */
  access?: AccessConfig;
}

function requiredEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const masterKey = requiredEnv(env, "MASTER_KEY");
  const publicBaseUrlRaw = env.PUBLIC_BASE_URL?.trim();
  const access = parseAccessConfig(env);
  const adminSecret = env.ADMIN_SECRET?.trim() || "";
  if (!access && !adminSecret) {
    throw new Error("Missing required environment variable: ADMIN_SECRET (required unless Cloudflare Access mode is configured)");
  }
  const dbPath = env.DB_PATH?.trim() || "./data/gateway.db";
  const mediaDir = env.MEDIA_DIR?.trim()
    ? env.MEDIA_DIR.trim()
    : dbPath === ":memory:"
      ? null
      : resolve(dirname(dbPath), "media-cache");
  const mediaHostToken = env.MARKDOWN_IMAGE_HOST_TOKEN?.trim();
  let markdownImageHost: GatewayConfig["markdownImageHost"];
  if (mediaHostToken) {
    const url = URL.parse(env.MARKDOWN_IMAGE_HOST_URL?.trim() || "https://media.moeblue.top");
    if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("MARKDOWN_IMAGE_HOST_URL must be an HTTPS origin");
    }
    markdownImageHost = { baseUrl: url.origin, token: mediaHostToken };
  }

  return {
    port: positiveInt(env.PORT, 8787),
    host: env.HOST?.trim() || "0.0.0.0",
    publicBaseUrl: publicBaseUrlRaw ? publicBaseUrlRaw.replace(/\/+$/, "") : null,
    adminSecret,
    masterKey,
    mediaSigningKey: env.MEDIA_SIGNING_KEY?.trim() || masterKey,
    dbPath,
    mediaDir,
    mediaTtlMs: positiveInt(env.MEDIA_TTL_MS, 5 * 60 * 1000),
    mediaMaxBytes: positiveInt(env.MEDIA_MAX_BYTES, 50 * 1024 * 1024),
    mediaMaxTotalBytes: positiveInt(env.MEDIA_MAX_TOTAL_BYTES, 512 * 1024 * 1024),
    ...(markdownImageHost ? { markdownImageHost } : {}),
    workerTimeoutMs: positiveInt(env.WORKER_TIMEOUT_MS, 15_000),
    allowPrivateWorkerUrls: env.ALLOW_PRIVATE_WORKER_URLS?.trim().toLowerCase() === "true",
    ...(access ? { access } : {}),
  };
}

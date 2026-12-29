import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constantTimeEqual } from "../crypto/aes.js";

const ALLOWED_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "application/octet-stream",
]);

const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export interface StoredMediaMeta {
  mediaId: string;
  workerId: string;
  contentType: string;
  fileName: string | null;
  size: number;
  expiresAt: number;
}

interface InternalEntry extends StoredMediaMeta {
  filePath?: string;
  buffer?: Buffer;
}

export interface MediaStoreOptions {
  signingKey: string;
  mediaDir: string | null;
  ttlMs?: number;
  maxBytes?: number;
  maxTotalBytes?: number;
}

export class MediaTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Media exceeds maximum size of ${maxBytes} bytes`);
    this.name = "MediaTooLargeError";
  }
}

export class UnsupportedMediaTypeError extends Error {
  constructor(contentType: string) {
    super(`Unsupported media content-type: ${contentType}`);
    this.name = "UnsupportedMediaTypeError";
  }
}

export function normalizeMediaContentType(raw: string | null | undefined): string {
  const base = (raw || "").split(";")[0]?.trim().toLowerCase() || "";
  if (!ALLOWED_CONTENT_TYPES.has(base)) {
    throw new UnsupportedMediaTypeError(base || "(empty)");
  }
  return base;
}

export class MediaStore {
  private readonly entries = new Map<string, InternalEntry>();
  private totalBytes = 0;
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly maxTotalBytes: number;
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(private readonly options: MediaStoreOptions) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    if (options.mediaDir) {
      mkdirSync(options.mediaDir, { recursive: true });
      // Reclaim orphaned ephemeral cache files left behind by an abrupt previous shutdown.
      for (const name of readdirSync(options.mediaDir)) {
        if (/^med_[a-f0-9]{32}$/.test(name)) {
          rmSync(join(options.mediaDir, name), { force: true });
        }
      }
    }
    this.pruneTimer = setInterval(() => this.pruneExpired(), 60_000);
    this.pruneTimer.unref();
  }

  async putStream(input: {
    workerId: string;
    contentType: string;
    stream: ReadableStream<Uint8Array>;
    fileName?: string | null;
    ttlMs?: number;
  }): Promise<StoredMediaMeta> {
    const contentType = normalizeMediaContentType(input.contentType);
    const reader = input.stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > this.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new MediaTooLargeError(this.maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (size === 0) {
      throw new Error("Empty media body");
    }
    return this.putBuffer({
      workerId: input.workerId,
      contentType,
      buffer: Buffer.concat(chunks, size),
      fileName: input.fileName,
      ttlMs: input.ttlMs,
    });
  }

  putBuffer(input: {
    workerId: string;
    contentType: string;
    buffer: Buffer;
    fileName?: string | null;
    ttlMs?: number;
  }): StoredMediaMeta {
    const contentType = normalizeMediaContentType(input.contentType);
    if (input.buffer.byteLength === 0) throw new Error("Empty media body");
    if (input.buffer.byteLength > this.maxBytes) throw new MediaTooLargeError(this.maxBytes);

    this.pruneExpired();
    while (this.totalBytes + input.buffer.byteLength > this.maxTotalBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.deleteEntry(oldestKey);
    }

    const mediaId = `med_${randomBytes(16).toString("hex")}`;
    const expiresAt = Date.now() + (input.ttlMs ?? this.ttlMs);
    const safeName = input.fileName?.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || null;

    const entry: InternalEntry = {
      mediaId,
      workerId: input.workerId,
      contentType,
      fileName: safeName,
      size: input.buffer.byteLength,
      expiresAt,
    };

    if (this.options.mediaDir) {
      const filePath = join(this.options.mediaDir, mediaId);
      writeFileSync(filePath, input.buffer, { mode: 0o600 });
      entry.filePath = filePath;
    } else {
      entry.buffer = input.buffer;
    }

    this.entries.set(mediaId, entry);
    this.totalBytes += entry.size;
    return {
      mediaId: entry.mediaId,
      workerId: entry.workerId,
      contentType: entry.contentType,
      fileName: entry.fileName,
      size: entry.size,
      expiresAt: entry.expiresAt,
    };
  }

  getForWorker(mediaId: string, workerId: string, now = Date.now()): { meta: StoredMediaMeta; buffer: Buffer } | null {
    const loaded = this.get(mediaId, now);
    if (!loaded || loaded.meta.workerId !== workerId) return null;
    return loaded;
  }

  get(mediaId: string, now = Date.now()): { meta: StoredMediaMeta; buffer: Buffer } | null {
    const entry = this.entries.get(mediaId);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.deleteEntry(mediaId);
      return null;
    }
    let buffer: Buffer;
    if (entry.buffer) {
      buffer = entry.buffer;
    } else if (entry.filePath && existsSync(entry.filePath)) {
      buffer = readFileSync(entry.filePath);
    } else {
      this.deleteEntry(mediaId);
      return null;
    }
    return {
      meta: {
        mediaId: entry.mediaId,
        workerId: entry.workerId,
        contentType: entry.contentType,
        fileName: entry.fileName,
        size: entry.size,
        expiresAt: entry.expiresAt,
      },
      buffer,
    };
  }

  signDownloadToken(mediaId: string, ttlMs = this.ttlMs): string {
    const payload = { mediaId, exp: Date.now() + ttlMs };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return `${encoded}.${this.hmac(encoded)}`;
  }

  verifyDownloadToken(token: string, now = Date.now()): { mediaId: string; exp: number } | null {
    const [encoded, sig] = token.split(".");
    if (!encoded || !sig) return null;
    if (!constantTimeEqual(sig, this.hmac(encoded))) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
        mediaId?: unknown;
        exp?: unknown;
      };
      if (
        typeof parsed.mediaId !== "string" ||
        !/^med_[a-f0-9]{32}$/.test(parsed.mediaId) ||
        typeof parsed.exp !== "number" ||
        parsed.exp <= now
      ) {
        return null;
      }
      return { mediaId: parsed.mediaId, exp: parsed.exp };
    } catch {
      return null;
    }
  }

  pruneExpired(now = Date.now()): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.deleteEntry(key);
      }
    }
  }

  dispose(): void {
    clearInterval(this.pruneTimer);
    for (const key of [...this.entries.keys()]) {
      this.deleteEntry(key);
    }
  }

  private deleteEntry(mediaId: string): void {
    const entry = this.entries.get(mediaId);
    if (!entry) return;
    this.entries.delete(mediaId);
    this.totalBytes = Math.max(0, this.totalBytes - entry.size);
    if (entry.filePath) {
      rmSync(entry.filePath, { force: true });
    }
  }

  private hmac(encoded: string): string {
    return createHmac("sha256", this.options.signingKey).update(`media:${encoded}`, "utf8").digest("base64url");
  }
}

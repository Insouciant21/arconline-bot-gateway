import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { open, readFile, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constantTimeEqual } from "../crypto/aes.js";

const EXACT_ALLOWED_CONTENT_TYPES = new Set([
  "application/pdf",
  "text/plain",
  "application/json",
  "application/octet-stream",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-tar",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/vnd.rar",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const FILE_STREAM_BUFFER_BYTES = 256 * 1024;
const MIME_TOKEN_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;

export interface StoredMediaMeta {
  mediaId: string;
  workerId: string;
  contentType: string;
  fileName: string | null;
  size: number;
  expiresAt: number;
}

interface InternalEntry {
  meta: StoredMediaMeta;
  filePath?: string;
  buffer?: Buffer<ArrayBuffer>;
}

type AttachmentBody = { kind: "buffer"; buffer: Buffer<ArrayBuffer> } | { kind: "file"; file: FileHandle };

export type MediaAttachment = AttachmentBody & {
  meta: StoredMediaMeta;
  release(): Promise<void>;
};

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

/**
 * Pass-through oriented MIME policy: accept any well-formed `image/*`, `video/*`, `audio/*` type plus the
 * explicit document/archive allowlist above. Reject executable/script-renderable types such as `text/html`,
 * `application/xhtml+xml`, `image/svg+xml` (XSS vectors when served from `/media/:token`), and malformed tokens.
 */
export function normalizeMediaContentType(raw: string | null | undefined): string {
  const base = (raw || "").split(";")[0]?.trim().toLowerCase() || "";
  const slash = base.indexOf("/");
  if (slash <= 0 || base.indexOf("/", slash + 1) !== -1) {
    throw new UnsupportedMediaTypeError(base || "(empty)");
  }
  const type = base.slice(0, slash);
  const subtype = base.slice(slash + 1);
  if (!MIME_TOKEN_PATTERN.test(type) || !MIME_TOKEN_PATTERN.test(subtype)) {
    throw new UnsupportedMediaTypeError(base || "(empty)");
  }
  if (type === "image" && subtype !== "svg+xml") return base;
  if ((type === "video" || type === "audio") && subtype !== "svg+xml") return base;
  if (EXACT_ALLOWED_CONTENT_TYPES.has(base)) return base;
  throw new UnsupportedMediaTypeError(base || "(empty)");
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
    const mediaId = `med_${randomBytes(16).toString("hex")}`;
    const filePath = this.options.mediaDir ? join(this.options.mediaDir, mediaId) : undefined;
    const file = filePath ? await open(filePath, "wx", 0o600) : undefined;
    const maxBytes = this.maxBytes;
    let size = 0;
    async function* countBytes(source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new MediaTooLargeError(maxBytes);
        yield chunk;
      }
    }

    try {
      let storage: Pick<InternalEntry, "filePath" | "buffer">;
      if (file) {
        await pipeline(input.stream, countBytes, file.createWriteStream({ highWaterMark: FILE_STREAM_BUFFER_BYTES }));
        storage = { filePath };
      } else {
        const chunks: Uint8Array[] = [];
        for await (const chunk of countBytes(input.stream)) chunks.push(chunk);
        storage = { buffer: Buffer.concat(chunks, size) };
      }
      if (size === 0) throw new Error("Empty media body");

      this.pruneExpired();
      while (this.totalBytes + size > this.maxTotalBytes) {
        const oldestKey = this.entries.keys().next().value;
        if (!oldestKey) break;
        this.deleteEntry(oldestKey);
      }
      const meta: StoredMediaMeta = {
        mediaId,
        workerId: input.workerId,
        contentType,
        fileName: input.fileName?.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || null,
        size,
        expiresAt: Date.now() + (input.ttlMs ?? this.ttlMs),
      };
      this.entries.set(mediaId, { meta, ...storage });
      this.totalBytes += size;
      return { ...meta };
    } catch (error) {
      if (filePath) await rm(filePath, { force: true });
      throw error;
    }
  }

  async getForWorker(mediaId: string, workerId: string, now = Date.now()) {
    const entry = this.findEntry(mediaId, now);
    return entry?.meta.workerId === workerId ? this.loadBuffer(entry) : null;
  }

  async get(mediaId: string, now = Date.now()) {
    const entry = this.findEntry(mediaId, now);
    return entry ? this.loadBuffer(entry) : null;
  }

  async openAttachment(
    mediaId: string,
    workerId: string | undefined,
    validate?: (meta: StoredMediaMeta) => void,
  ): Promise<MediaAttachment | null> {
    const entry = this.findEntry(mediaId, Date.now());
    if (!entry || (workerId !== undefined && entry.meta.workerId !== workerId)) return null;
    const meta = { ...entry.meta };
    validate?.(meta);
    if (entry.buffer) return { kind: "buffer", meta, buffer: entry.buffer, async release() {} };
    if (!entry.filePath) return null;
    try {
      // The descriptor remains readable after expiry or eviction removes the cache path.
      const file = await open(entry.filePath);
      return {
        kind: "file", meta, file,
        async release() {
          await file.close().catch((error: NodeJS.ErrnoException) => {
            console.warn("[gateway] Failed to close a media attachment:", error.code);
          });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.deleteEntry(mediaId);
      return null;
    }
  }

  async openDownload(mediaId: string, headOnly: boolean): Promise<{
    meta: StoredMediaMeta;
    body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> | null;
  } | null> {
    const entry = this.findEntry(mediaId, Date.now());
    if (!entry) return null;
    if (entry.buffer) {
      return { meta: { ...entry.meta }, body: headOnly ? null : new Uint8Array(entry.buffer) };
    }
    if (!entry.filePath) return null;
    try {
      const file = await open(entry.filePath);
      if (headOnly) {
        await file.close();
        return { meta: { ...entry.meta }, body: null };
      }
      const stream = file.createReadStream({ highWaterMark: FILE_STREAM_BUFFER_BYTES });
      // Node budgets bytes in its stream. The Web adapter can queue one extra chunk per response.
      const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
      return { meta: { ...entry.meta }, body };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.deleteEntry(mediaId);
      return null;
    }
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
      if (entry.meta.expiresAt <= now) {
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

  private findEntry(mediaId: string, now: number): InternalEntry | undefined {
    const entry = this.entries.get(mediaId);
    if (entry && entry.meta.expiresAt <= now) {
      this.deleteEntry(mediaId);
      return undefined;
    }
    return entry;
  }

  private async loadBuffer(entry: InternalEntry): Promise<{ meta: StoredMediaMeta; buffer: Buffer<ArrayBuffer> } | null> {
    try {
      const buffer = entry.buffer ?? (entry.filePath ? await readFile(entry.filePath) : undefined);
      return buffer ? { meta: { ...entry.meta }, buffer } : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.deleteEntry(entry.meta.mediaId);
      return null;
    }
  }

  private deleteEntry(mediaId: string): void {
    const entry = this.entries.get(mediaId);
    if (!entry) return;
    this.entries.delete(mediaId);
    this.totalBytes = Math.max(0, this.totalBytes - entry.meta.size);
    if (entry.filePath) {
      rmSync(entry.filePath, { force: true });
    }
  }

  private hmac(encoded: string): string {
    return createHmac("sha256", this.options.signingKey).update(`media:${encoded}`, "utf8").digest("base64url");
  }
}

import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { MediaAttachment } from "../media/store.js";

const FILE_CHUNK_BYTES = 256 * 1024;

export interface MultipartAttachment {
  name: string;
  fileName: string;
  attachment: MediaAttachment;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "\r\n");
}

function escapeHeaderValue(value: string): string {
  return value.replace(/[\r\n"\\]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encode multipart fields without converting disk attachments into in-memory Blobs. */
export function createMultipartBody(fields: Map<string, string>, files: MultipartAttachment[]): RequestInit {
  const boundary = `gateway-${randomUUID()}`;
  const parts = new Map<string, { header: Buffer; attachment?: MediaAttachment }>();
  for (const [name, value] of fields) {
    parts.set(name, { header: Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${escapeHeaderValue(normalizeLineEndings(name))}"\r\n\r\n` +
      `${normalizeLineEndings(value)}\r\n`,
    ) });
  }
  for (const { name, fileName, attachment } of files) {
    parts.set(name, {
      header: Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeHeaderValue(name)}"` +
        (fileName ? `; filename="${escapeHeaderValue(fileName)}"` : "") + "\r\n" +
        `Content-Type: ${attachment.meta.contentType}\r\n\r\n`,
      ),
      attachment,
    });
  }
  const newline = Buffer.from("\r\n");
  const end = Buffer.from(`--${boundary}--\r\n`);
  let length = end.length;
  for (const { header, attachment } of parts.values()) {
    length += header.length;
    if (attachment) length += attachment.meta.size + newline.length;
  }

  async function* encode() {
    for (const { header, attachment } of parts.values()) {
      yield header;
      if (!attachment) continue;
      if (attachment.kind === "buffer") yield attachment.buffer;
      else {
        yield* attachment.file.createReadStream({ highWaterMark: FILE_CHUNK_BYTES });
      }
      yield newline;
    }
    yield end;
  }
  return {
    redirect: "error",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(length) },
    body: Readable.toWeb(Readable.from(encode(), { objectMode: false }), {
      strategy: { highWaterMark: 1 },
    }) as ReadableStream<Uint8Array>,
    duplex: "half",
  };
}

import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { MediaTooLargeError, UnsupportedMediaTypeError, type MediaStore } from "./store.js";

const extensions = new Map([
  ["image/png", [".png"]], ["image/jpeg", [".jpg", ".jpeg"]],
  ["image/gif", [".gif"]], ["image/webp", [".webp"]],
]);

// Keep the accepted formats and header checks aligned with level-insouciant's media-client.
function hasImageSignature(bytes: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case "image/png": return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    case "image/jpeg": return bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
    case "image/gif": return ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6));
    case "image/webp": return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
    default: return false;
  }
}

export async function loadMarkdownImage(store: MediaStore, workerId: string, mediaId: string, maxBytes: number) {
  const image = await store.openAttachment(mediaId, workerId, (meta) => {
    if (!extensions.has(meta.contentType)) throw new UnsupportedMediaTypeError(meta.contentType);
    if (meta.size > maxBytes) throw new MediaTooLargeError(maxBytes);
  });
  if (!image) throw new Error("Image not found or expired");
  try {
    const { contentType } = image.meta;
    const bytes = image.kind === "file" ? await image.file.readFile() : image.buffer;
    if (!hasImageSignature(bytes, contentType)) throw new Error("Image bytes do not match the declared Content-Type");
    const name = basename((image.meta.fileName || "image").replaceAll("\\", "/"));
    const allowed = extensions.get(contentType)!;
    const current = extname(name);
    const fileName = allowed.includes(current.toLowerCase()) ? name : `${name.slice(0, name.length - current.length) || "image"}${allowed[0]}`;
    return { bytes, contentType, fileName };
  } finally {
    await image.release();
  }
}

type PublicAsset = { assetId: string; publicUrl: string };

type MediaHostAsset = { id?: string; publicUrl?: string };

function publicAsset(raw: MediaHostAsset | undefined): PublicAsset {
  const url = typeof raw?.publicUrl === "string" ? URL.parse(raw.publicUrl) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || typeof raw?.id !== "string") {
    throw new Error("Image host did not return a public image URL");
  }
  return { assetId: raw.id, publicUrl: url.href };
}

export class MarkdownImageHost {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async upload(image: Awaited<ReturnType<typeof loadMarkdownImage>>) {
    // Same contract as packages/media-client: create an upload session, then PUT with its short-lived token.
    const sessionResponse = await this.request(`${this.baseUrl}/api/v1/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: image.fileName, mimeType: image.contentType,
        sizeBytes: image.bytes.byteLength, sha256: createHash("sha256").update(image.bytes).digest("hex") }),
    }) as { data?: { status?: string; asset?: MediaHostAsset; uploadToken?: string; uploadUrl?: string } } | null;
    const session = sessionResponse?.data;
    if (session?.status === "COMPLETED") return publicAsset(session.asset);
    const url = session?.uploadUrl ? URL.parse(session.uploadUrl) : null;
    if (!url || url.origin !== new URL(this.baseUrl).origin || url.username || url.password ||
      !/^\/api\/v1\/uploads\/[^/]+$/.test(url.pathname) || !session?.uploadToken) {
      throw new Error("Image host returned an invalid upload session");
    }
    const response = await this.request(url.href, {
      method: "PUT",
      headers: { authorization: `Bearer ${session.uploadToken}`, "content-type": image.contentType },
      body: image.bytes,
    }) as { data?: MediaHostAsset } | null;
    return publicAsset(response?.data);
  }

  private async request(url: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new Error("Image host request failed");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Image host request failed (HTTP ${response.status})`);
    }
    return response.json().catch(() => null);
  }
}

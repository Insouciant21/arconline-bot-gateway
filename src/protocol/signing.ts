import { createHmac } from "node:crypto";
import { constantTimeEqual } from "../crypto/aes.js";
import { VALID_PLATFORMS, VALID_SCENES, type ReplyTokenPayload } from "./types.js";

const DEFAULT_MAX_SKEW_SECONDS = 5 * 60;
const SIGNATURE_PREFIX = "v1=";

/**
 * Sign an outbound Gateway -> Worker HTTP request body with HMAC-SHA256 over `${timestamp}.${rawBody}`.
 */
export function signGatewayBody(secret: string, timestampSec: string, rawBody: string): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`, "utf8")
    .digest("hex");
  return `${SIGNATURE_PREFIX}${digest}`;
}

export function verifyGatewaySignature(
  secret: string,
  timestampHeader: string | undefined | null,
  signatureHeader: string | undefined | null,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = DEFAULT_MAX_SKEW_SECONDS,
): boolean {
  if (!timestampHeader || !signatureHeader) return false;
  if (!/^\d{1,20}$/.test(timestampHeader)) return false;
  const ts = Number(timestampHeader);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > maxSkewSec) return false;
  if (!signatureHeader.startsWith(SIGNATURE_PREFIX)) return false;
  const expected = signGatewayBody(secret, timestampHeader, rawBody);
  return constantTimeEqual(signatureHeader, expected);
}

export class ReplyTokenSigner {
  constructor(private readonly signingKey: string) {}

  sign(payload: ReplyTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = this.hmac(encoded);
    return `rpl_${encoded}.${sig}`;
  }

  verify(token: string, now = Date.now()): ReplyTokenPayload | null {
    if (!token.startsWith("rpl_")) return null;
    const body = token.slice(4);
    const dotIndex = body.indexOf(".");
    if (dotIndex <= 0) return null;
    const encoded = body.slice(0, dotIndex);
    const sig = body.slice(dotIndex + 1);
    if (!encoded || !sig || sig.includes(".")) return null;
    if (!constantTimeEqual(sig, this.hmac(encoded))) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<ReplyTokenPayload>;
      if (
        parsed.v !== 1 ||
        typeof parsed.sessionId !== "string" || !parsed.sessionId ||
        typeof parsed.botId !== "string" || !parsed.botId ||
        typeof parsed.platform !== "string" || !VALID_PLATFORMS.has(parsed.platform) ||
        typeof parsed.workerId !== "string" || !parsed.workerId ||
        typeof parsed.scene !== "string" || !VALID_SCENES.has(parsed.scene) ||
        typeof parsed.conversationId !== "string" || !parsed.conversationId ||
        typeof parsed.senderId !== "string" || !parsed.senderId ||
        typeof parsed.replyToMessageId !== "string" || !parsed.replyToMessageId ||
        (parsed.platformEventId !== undefined && (typeof parsed.platformEventId !== "string" || !parsed.platformEventId)) ||
        (parsed.privateReplyUserId !== undefined && (typeof parsed.privateReplyUserId !== "string" || !parsed.privateReplyUserId)) ||
        (parsed.fileIds !== undefined && (!Array.isArray(parsed.fileIds) || parsed.fileIds.some((id) => typeof id !== "string" || !id))) ||
        (parsed.canReply !== undefined && parsed.canReply !== false) ||
        typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp) || parsed.exp <= now ||
        typeof parsed.maxMessages !== "number" || !Number.isSafeInteger(parsed.maxMessages) || parsed.maxMessages < 1 ||
        (parsed.threadId !== undefined && (typeof parsed.threadId !== "number" || !Number.isSafeInteger(parsed.threadId) || parsed.threadId <= 0)) ||
        (parsed.traceId !== undefined && (typeof parsed.traceId !== "string" ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(parsed.traceId)))
      ) {
        return null;
      }
      return parsed as ReplyTokenPayload;
    } catch {
      return null;
    }
  }

  private hmac(encoded: string): string {
    return createHmac("sha256", this.signingKey).update(`reply:${encoded}`, "utf8").digest("base64url");
  }
}

import type { QqCredentials, Scene } from "../protocol/types.js";
import type { QqTokenManager } from "./token.js";

const QQ_API_BASE = "https://api.bot.qq.com";
const QQ_REQUEST_TIMEOUT_MS = 30_000;

export interface QqUploadFileOptions {
  fileType: 1 | 4;
  url?: string;
  fileData?: string;
  fileName?: string;
}

export interface QqSendMessageOptions {
  msgType: 0 | 7;
  content?: string;
  media?: { file_info: string };
  msgId?: string;
  msgSeq?: number;
}

export class QqApiClient {
  constructor(
    private readonly tokenManager: QqTokenManager,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async uploadFile(
    creds: QqCredentials,
    scene: Scene,
    targetId: string,
    options: QqUploadFileOptions,
  ): Promise<string> {
    const path = scene === "group"
      ? `/v2/groups/${encodeURIComponent(targetId)}/files`
      : `/v2/users/${encodeURIComponent(targetId)}/files`;
    // QQ requires `file_name` for binary (`file_data`) uploads; supply a deterministic
    // default derived from file_type so fallback uploads never omit it.
    const defaultFileName = options.fileType === 1 ? "image.png" : "file.bin";
    const resolvedFileName = options.fileName?.trim() || (options.fileData ? defaultFileName : undefined);
    const payload = await this.request<{ file_info?: string }>(creds, path, {
      file_type: options.fileType,
      srv_send_msg: false,
      ...(options.url ? { url: options.url } : {}),
      ...(options.fileData ? { file_data: options.fileData } : {}),
      ...(resolvedFileName ? { file_name: resolvedFileName } : {}),
    });
    if (!payload.file_info) {
      throw new Error("QQ file upload response missing file_info");
    }
    return payload.file_info;
  }

  async sendMessage(
    creds: QqCredentials,
    scene: Scene,
    targetId: string,
    options: QqSendMessageOptions,
  ): Promise<{ id?: string }> {
    const path = scene === "group"
      ? `/v2/groups/${encodeURIComponent(targetId)}/messages`
      : `/v2/users/${encodeURIComponent(targetId)}/messages`;
    return this.request<{ id?: string }>(creds, path, {
      msg_type: options.msgType,
      ...(options.content !== undefined ? { content: options.content } : {}),
      ...(options.media ? { media: options.media } : {}),
      ...(options.msgId ? { msg_id: options.msgId } : {}),
      ...(options.msgSeq !== undefined ? { msg_seq: options.msgSeq } : {}),
    });
  }

  private async request<T>(creds: QqCredentials, path: string, body: unknown, retryAuth = true): Promise<T> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret);
    const response = await this.fetchImpl(`${QQ_API_BASE}${path}`, {
      method: "POST",
      headers: {
        authorization: `QQBot ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(QQ_REQUEST_TIMEOUT_MS),
    });

    if (response.status === 401 && retryAuth) {
      this.tokenManager.invalidate(creds.appId);
      return this.request<T>(creds, path, body, false);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`QQ OpenAPI ${path} failed (${response.status}): ${text}`);
    }
    return await response.json() as T;
  }
}

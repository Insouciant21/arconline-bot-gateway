import { isIP } from "node:net";
import type { WorkerRecord } from "../db/repositories.js";
import { signGatewayBody } from "../protocol/signing.js";
import {
  validateManifest,
  validateWorkerEventResponse,
  type CanonicalEventEnvelope,
  type WorkerEventResponse,
  type WorkerManifest,
} from "../protocol/types.js";

export function isAllowedWorkerUrl(rawUrl: string, allowPrivate = false): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (allowPrivate) {
    return url.protocol === "https:" || url.protocol === "http:";
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || !host.includes(".")) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (isIP(host) !== 0) return false;
  return true;
}

export class WorkerClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "WorkerClientError";
  }
}

export class WorkerClient {
  constructor(
    private readonly options: {
      timeoutMs: number;
      fetchImpl?: typeof fetch;
      nowSeconds?: () => number;
    },
  ) {}

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private get nowSeconds(): () => number {
    return this.options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  async ping(worker: WorkerRecord): Promise<{
    ok: boolean;
    latencyMs: number;
    manifest?: WorkerManifest;
    name?: string;
    description?: string;
  }> {
    if (!worker.endpointUrl) {
      throw new WorkerClientError("Worker has no endpointUrl configured (outbound-only worker)");
    }
    const rawBody = JSON.stringify({
      version: 1,
      type: "ping",
      workerId: worker.id,
      timestamp: new Date().toISOString(),
    });
    const ts = String(this.nowSeconds());
    const signature = signGatewayBody(worker.signingSecret, ts, rawBody);
    const started = Date.now();

    const response = await this.fetchImpl(worker.endpointUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-gateway-action": "ping",
        "x-gateway-timestamp": ts,
        "x-gateway-delivery-id": `ping_${ts}`,
        "x-gateway-signature": signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });

    const latencyMs = Date.now() - started;
    const text = await response.text().catch(() => "");
    let payload: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = text ? JSON.parse(text) : undefined;
      payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;
    } catch {
      payload = undefined;
    }

    if (!response.ok) {
      const msg = typeof payload?.error === "string" ? payload.error : `Worker ping failed (HTTP ${response.status})`;
      throw new WorkerClientError(msg, response.status);
    }
    if (!payload || payload.ok === false) {
      throw new WorkerClientError("Worker ping returned an invalid JSON response", response.status);
    }

    // Preserve any existing manifest on health-only pings (e.g. `{"ok":true}`) unless the
    // worker explicitly supplies a manifest object or top-level commands array.
    let manifest: WorkerManifest | undefined;
    if (payload.manifest !== undefined && payload.manifest !== null) {
      manifest = validateManifest(payload.manifest) ?? undefined;
    } else if (Array.isArray(payload.commands)) {
      manifest = validateManifest(payload) ?? undefined;
    }

    return {
      ok: true,
      latencyMs,
      ...(manifest ? { manifest } : {}),
      ...(typeof payload.name === "string" && payload.name.trim() ? { name: payload.name.trim() } : {}),
      ...(typeof payload.description === "string" && payload.description.trim()
        ? { description: payload.description.trim() }
        : {}),
    };
  }

  async dispatchEvent(worker: WorkerRecord, envelope: CanonicalEventEnvelope): Promise<WorkerEventResponse> {
    if (!worker.endpointUrl) {
      throw new WorkerClientError(`Worker "${worker.id}" has no endpointUrl configured`);
    }
    const rawBody = JSON.stringify(envelope);
    const ts = String(this.nowSeconds());
    const signature = signGatewayBody(worker.signingSecret, ts, rawBody);

    const response = await this.fetchImpl(worker.endpointUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-gateway-action": "event",
        "x-gateway-timestamp": ts,
        "x-gateway-delivery-id": envelope.deliveryId,
        "x-gateway-signature": signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });

    if (response.status === 204) {
      return { action: "ignore" };
    }

    const text = await response.text().catch(() => "");
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      payload = undefined;
    }

    if (!response.ok) {
      const errMsg = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
        ? (payload as { error: string }).error
        : `Worker "${worker.id}" returned HTTP ${response.status}`;
      throw new WorkerClientError(errMsg, response.status);
    }

    const parsed = validateWorkerEventResponse(response.status, payload, envelope.reply.maxMessages);
    if (!parsed) {
      throw new WorkerClientError(`Worker "${worker.id}" returned an invalid protocol response`, response.status);
    }
    return parsed;
  }
}

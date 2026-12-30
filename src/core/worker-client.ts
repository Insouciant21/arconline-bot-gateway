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
import type { RequestMonitor, RequestRecord } from "./request-monitor.js";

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
      requestMonitor: RequestMonitor;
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
    return this.post(worker, "ping", {
      version: 1,
      type: "ping",
      workerId: worker.id,
      timestamp: new Date().toISOString(),
    }, async (response, latencyMs, record) => {
      const parsed: unknown = await response.json().catch(() => undefined);
      const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined;

      if (!response.ok) {
        record.code = "WORKER_HTTP_ERROR";
        const msg = typeof payload?.error === "string" ? payload.error : `Worker ping failed (HTTP ${response.status})`;
        throw new WorkerClientError(msg, response.status);
      }
      if (!payload || payload.ok === false) {
        record.code = "WORKER_PROTOCOL_ERROR";
        throw new WorkerClientError("Worker ping returned an invalid JSON response", response.status);
      }

      // Health-only pings leave the existing manifest in place unless commands are supplied.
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
    });
  }

  async dispatchEvent(worker: WorkerRecord, envelope: CanonicalEventEnvelope): Promise<WorkerEventResponse> {
    return this.post<WorkerEventResponse>(worker, "event", envelope, async (response, _latencyMs, record) => {
      if (response.status === 204) {
        record.code = "WORKER_IGNORED";
        return { action: "ignore" };
      }

      const payload: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        record.code = "WORKER_HTTP_ERROR";
        const errMsg = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `Worker "${worker.id}" returned HTTP ${response.status}`;
        throw new WorkerClientError(errMsg, response.status);
      }

      const parsed = validateWorkerEventResponse(response.status, payload, envelope.reply.maxMessages);
      if (!parsed) {
        record.code = "WORKER_PROTOCOL_ERROR";
        throw new WorkerClientError(`Worker "${worker.id}" returned an invalid protocol response`, response.status);
      }
      record.code = parsed.action === "reply" ? "WORKER_REPLIED"
        : parsed.action === "defer" ? "WORKER_DEFERRED" : "WORKER_IGNORED";
      if (parsed.action === "reply") record.messageCount = parsed.messages.length;
      return parsed;
    });
  }

  private post<T>(
    worker: WorkerRecord,
    action: "ping" | "event",
    body: CanonicalEventEnvelope | { version: 1; type: "ping"; workerId: string; timestamp: string },
    parse: (response: Response, latencyMs: number, record: RequestRecord) => Promise<T>,
  ): Promise<T> {
    return this.options.requestMonitor.observe({ kind: "worker", operation: `POST ${action}`, workerId: worker.id }, async (record) => {
      const endpoint = worker.endpointUrl;
      if (!endpoint) {
        record.code = "WORKER_ENDPOINT_MISSING";
        throw new WorkerClientError(action === "ping"
          ? "Worker has no endpointUrl configured (outbound-only worker)"
          : `Worker "${worker.id}" has no endpointUrl configured`);
      }
      const rawBody = JSON.stringify(body);
      const ts = String(this.nowSeconds());
      const signature = signGatewayBody(worker.signingSecret, ts, rawBody);
      const started = Date.now();
      const signal = AbortSignal.timeout(this.options.timeoutMs);
      try {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-gateway-action": action,
            "x-gateway-timestamp": ts,
            "x-gateway-delivery-id": "deliveryId" in body ? body.deliveryId : `ping_${ts}`,
            "x-gateway-signature": signature,
          },
          body: rawBody,
          signal,
        });
        record.httpStatus = response.status;
        return await parse(response, Date.now() - started, record);
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
          record.code = "WORKER_TIMEOUT";
        } else if (record.httpStatus === null) {
          record.code = "WORKER_NETWORK_ERROR";
        }
        throw error;
      }
    });
  }
}

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { PlatformApiError, type DeliveryState } from "../adapters/errors.js";
import { REQUEST_CAPACITY, REQUEST_RETENTION_MS, type RequestHistory } from "../db/request-history.js";
import type { Platform, Scene } from "../protocol/types.js";

const MAX_PENDING_WRITES = 2_000;
const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
const FLUSH_MS = 250;

export const REQUEST_KINDS = ["incoming", "routing", "worker", "platform"] as const;
export type RequestKind = typeof REQUEST_KINDS[number];
export type TraceSpanKind = RequestKind | "stage";
export const REQUEST_OUTCOMES = ["running", "ok", "error", "skipped", "fallback", "partial", "interrupted"] as const;
export type RequestOutcome = typeof REQUEST_OUTCOMES[number];

interface RequestTarget {
  botId?: string;
  workerId?: string;
  platform?: Platform;
  scene?: Scene;
}

interface RequestDescription extends RequestTarget {
  kind: TraceSpanKind;
  operation: string;
  messageCount?: number;
  attachmentCount?: number;
}

export interface RequestRecord extends RequestDescription {
  id: string;
  requestId: string;
  traceId: string;
  parentId?: string;
  startedAt: number;
  durationMs: number | null;
  httpStatus: number | null;
  outcome: RequestOutcome;
  code?: string;
  command?: string;
  platformCode?: number;
  deliveryState?: DeliveryState;
  retryable?: boolean;
  retryAfterSeconds?: number;
  mediaBytes?: number;
  mediaType?: string;
  upstreamStatus?: number;
  platformTraceId?: string;
  retries?: number;
  mediaPath?: string;
  mediaFallback?: string;
  uploadParts?: number;
  uploadConcurrency?: number;
  timings?: Record<string, number>;
  remoteParentId?: string;
  attributes?: Record<string, string | number | boolean>;
  events?: Array<{ name: string; offsetMs: number; attributes?: Record<string, string | number | boolean> }>;
  links?: Array<{ traceId: string; spanId?: string }>;
}

export interface RequestKindStats {
  kind: RequestKind;
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  maxMs: number | null;
  errors: number;
}

export interface RequestFilter {
  kind?: RequestKind;
  requestId?: string;
  platform?: Platform;
  botId?: string;
  workerId?: string;
  outcome?: RequestOutcome;
  operation?: string;
  errorsOnly?: boolean;
  hours?: number;
  cursor?: string;
}

export interface RequestMonitorSnapshot {
  records: RequestRecord[];
  count: number;
  errors: number;
  inProgress: number;
  p50Ms: number | null;
  p95Ms: number | null;
  byKind: RequestKindStats[];
  operations: string[];
  windowMs: number;
  capacity: number;
  retentionMs: number;
  traceId: string | null;
  nextCursor: string | null;
  traces?: Array<{
    traceId: string;
    rootId: string;
    rootOperation: string;
    botId?: string;
    workerId?: string;
    platform?: string;
    startedAt: number;
    endAt: number;
    durationMs: number;
    spanCount: number;
    errorCount: number;
    hasFallback: boolean;
  }>;
  writePending: number;
  droppedUpdates: number;
}

export class RequestMonitor {
  private readonly currentRequest = new AsyncLocalStorage<RequestRecord>();
  private readonly pending = new Map<string, RequestRecord>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private droppedUpdates = 0;
  private writeFailed = false;

  constructor(private readonly history: RequestHistory) {}

  tag(target: Partial<Pick<RequestRecord, keyof RequestTarget | "traceId" | "code" | "outcome" |
    "messageCount" | "attachmentCount" | "mediaBytes" | "mediaType">>): void {
    const request = this.currentRequest.getStore();
    if (!request) return;
    Object.assign(request, target);
    this.enqueue(request);
  }

  observe<T>(description: RequestDescription, action: (record: RequestRecord) => Promise<T>): Promise<T> {
    const parent = description.kind === "incoming" ? undefined : this.currentRequest.getStore();
    const id = randomUUID();
    const record: RequestRecord = {
      botId: parent?.botId,
      workerId: parent?.workerId,
      platform: parent?.platform,
      scene: parent?.scene,
      ...description,
      id,
      requestId: parent?.requestId ?? id,
      traceId: parent?.traceId ?? id,
      parentId: parent?.id,
      startedAt: Date.now(),
      durationMs: null,
      httpStatus: null,
      outcome: "running",
    };
    this.enqueue(record);
    const started = performance.now();

    return this.currentRequest.run(record, async () => {
      try {
        const result = await action(record);
        if (record.outcome === "running") record.outcome = (record.httpStatus ?? 0) >= 400 ? "error" : "ok";
        if (record.outcome === "error") record.code ??= "HTTP_ERROR";
        return result;
      } catch (error) {
        record.outcome = "error";
        if (error instanceof PlatformApiError) {
          record.httpStatus = error.status ?? null;
          record.deliveryState = error.deliveryState;
          record.retryable = error.retryable;
          if (typeof error.retryAfterSeconds === "number" && Number.isFinite(error.retryAfterSeconds)) {
            record.retryAfterSeconds = error.retryAfterSeconds;
          }
          if (typeof error.platformCode === "number" && Number.isFinite(error.platformCode)) {
            record.platformCode = error.platformCode;
          }
          record.code ??= error.code;
        }
        record.code ??= error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "REQUEST_FAILED";
        throw error;
      } finally {
        record.durationMs = Math.round((performance.now() - started) * 10) / 10;
        this.enqueue(record);
      }
    });
  }

  private enqueue(record: RequestRecord): void {
    if (this.pending.has(record.id) || this.pending.size < MAX_PENDING_WRITES) {
      this.pending.set(record.id, record);
    } else {
      this.droppedUpdates++;
    }
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS).unref();
  }

  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.pending.size === 0) return;
    try {
      this.history.write(this.pending.values());
      this.pending.clear();
      this.writeFailed = false;
    } catch {
      if (!this.writeFailed) console.error("[gateway] request history write failed");
      this.writeFailed = true;
    }
  }

  snapshot(filter: RequestFilter = {}): RequestMonitorSnapshot {
    this.flush();
    const hours = filter.hours;
    const windowMs = filter.requestId ? REQUEST_RETENTION_MS
      : hours !== undefined && Number.isFinite(hours) && hours > 0
        ? Math.min(REQUEST_RETENTION_MS, hours * 60 * 60_000)
        : DEFAULT_WINDOW_MS;
    return {
      ...this.history.read(filter, windowMs),
      windowMs, capacity: REQUEST_CAPACITY, retentionMs: REQUEST_RETENTION_MS,
      writePending: this.pending.size, droppedUpdates: this.droppedUpdates,
    };
  }
}

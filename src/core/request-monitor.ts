import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { PlatformApiError, type DeliveryState } from "../adapters/errors.js";
import type { Platform } from "../protocol/types.js";

const MAX_RECORDS = 2_000;
const WINDOW_MS = 15 * 60_000;
const PAGE_SIZE = 100;

export const REQUEST_KINDS = ["incoming", "worker", "platform"] as const;
export type RequestKind = typeof REQUEST_KINDS[number];

interface RequestTarget {
  botId?: string;
  workerId?: string;
  platform?: Platform;
}

interface RequestDescription extends RequestTarget {
  kind: RequestKind;
  operation: string;
}

export interface RequestRecord extends RequestDescription {
  id: string;
  requestId: string;
  startedAt: number;
  durationMs: number | null;
  httpStatus: number | null;
  outcome: "running" | "ok" | "error" | "fallback" | "partial";
  platformCode?: number;
  deliveryState?: DeliveryState;
}

export interface RequestMonitorSnapshot {
  records: RequestRecord[];
  count: number;
  errors: number;
  inProgress: number;
  p95Ms: number | null;
  windowMs: number;
  capacity: number;
}

export class RequestMonitor {
  private readonly currentRequest = new AsyncLocalStorage<RequestRecord>();
  private readonly records = new Array<RequestRecord | undefined>(MAX_RECORDS);
  private nextIndex = 0;

  tag(target: RequestTarget): void {
    const request = this.currentRequest.getStore();
    if (request) Object.assign(request, target);
  }

  observe<T>(description: RequestDescription, action: (record: RequestRecord) => Promise<T>): Promise<T> {
    const incoming = description.kind === "incoming";
    const parent = incoming ? undefined : this.currentRequest.getStore();
    const id = randomUUID();
    const record: RequestRecord = {
      botId: parent?.botId,
      workerId: parent?.workerId,
      platform: parent?.platform,
      ...description,
      id,
      requestId: parent?.requestId ?? id,
      startedAt: Date.now(),
      durationMs: null,
      httpStatus: null,
      outcome: "running",
    };
    this.records[this.nextIndex] = record;
    this.nextIndex = (this.nextIndex + 1) % MAX_RECORDS;
    const started = performance.now();

    const run = async () => {
      try {
        const result = await action(record);
        if (record.outcome === "running") record.outcome = (record.httpStatus ?? 0) >= 400 ? "error" : "ok";
        return result;
      } catch (error) {
        record.outcome = "error";
        if (error instanceof PlatformApiError) {
          record.httpStatus = error.status ?? null;
          record.deliveryState = error.deliveryState;
          if (typeof error.platformCode === "number") record.platformCode = error.platformCode;
        }
        throw error;
      } finally {
        record.durationMs = Math.round((performance.now() - started) * 10) / 10;
      }
    };
    return incoming ? this.currentRequest.run(record, run) : run();
  }

  snapshot(filter: { kind?: RequestKind; requestId?: string; errorsOnly?: boolean } = {}): RequestMonitorSnapshot {
    const cutoff = Date.now() - WINDOW_MS;
    const records: RequestRecord[] = [];
    const durations: number[] = [];
    let count = 0;
    let errors = 0;
    let inProgress = 0;
    for (let i = 1; i <= MAX_RECORDS; i++) {
      const record = this.records[(this.nextIndex - i + MAX_RECORDS) % MAX_RECORDS];
      if (!record || record.startedAt < cutoff) continue;
      if (filter.kind && record.kind !== filter.kind) continue;
      if (filter.requestId && record.requestId !== filter.requestId) continue;
      if (filter.errorsOnly && record.outcome !== "error") continue;
      count++;
      if (record.outcome === "error") errors++;
      if (record.durationMs === null) inProgress++;
      else durations.push(record.durationMs);
      if (records.length < PAGE_SIZE) records.push(record);
    }
    durations.sort((a, b) => a - b);
    return {
      records, count, errors, inProgress, windowMs: WINDOW_MS, capacity: MAX_RECORDS,
      p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    };
  }
}

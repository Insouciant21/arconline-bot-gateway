import type { Platform, Scene } from "./api.js";

export type RequestKind = "incoming" | "routing" | "worker" | "platform";
type RequestOutcome = "running" | "ok" | "error" | "skipped" | "fallback" | "partial" | "interrupted";
type TraceAttributes = Record<string, string | number | boolean>;

export interface RequestRecord {
  id: string;
  requestId: string;
  traceId: string;
  parentId?: string;
  remoteParentId?: string;
  kind: RequestKind | "stage";
  operation: string;
  botId?: string;
  workerId?: string;
  platform?: Platform;
  scene?: Scene;
  startedAt: number;
  durationMs: number | null;
  httpStatus: number | null;
  outcome: RequestOutcome;
  code?: string;
  command?: string;
  platformCode?: number;
  platformTraceId?: string;
  deliveryState?: "rejected" | "unknown";
  retryable?: boolean;
  retryAfterSeconds?: number;
  retries?: number;
  messageCount?: number;
  attachmentCount?: number;
  mediaType?: string;
  mediaBytes?: number;
  mediaPath?: string;
  mediaFallback?: string;
  uploadParts?: number;
  uploadConcurrency?: number;
  timings?: Record<string, number>;
  attributes?: TraceAttributes;
  events?: Array<{ name: string; offsetMs: number; attributes?: TraceAttributes }>;
  links?: Array<{ traceId: string; spanId?: string }>;
}

interface RequestKindStats {
  kind: RequestKind;
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  maxMs: number | null;
  errors: number;
}

interface TraceSummary {
  traceId: string;
  rootId: string;
  rootOperation: string;
  botId?: string;
  workerId?: string;
  platform?: Platform;
  startedAt: number;
  endAt: number;
  durationMs: number;
  spanCount: number;
  errorCount: number;
  hasFallback: boolean;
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
  traces?: TraceSummary[];
  writePending: number;
  droppedUpdates: number;
}

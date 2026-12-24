import type { InstanceRecord } from "../db/repositories.js";

export interface BotB50Score {
  songId: string;
  difficulty: number;
  score: number;
  rating: number;
  clearType: number;
  title: { en?: string; ja?: string; zh?: string; [key: string]: string | undefined };
}

export interface BotB50Payload {
  snapshotId: string;
  fetchedAt: string;
  potential: number;
  weightedPotential: number;
  mediaStatus: "processing" | "complete" | "failed";
  potentialImageKey: string | null;
  customImageKey?: string | null;
  user: {
    name: string | null;
    userCode: string | null;
    rating: number;
  };
  stats: {
    top10Sum: number;
    rest40Sum: number;
    weightedExact: number;
    top10Avg: number;
    top10Floor: number;
    b50Avg: number;
    b50Floor: number;
  };
  best50: BotB50Score[];
}

export interface BotJobPayload {
  id: string;
  kind: "sync" | "import" | "retry";
  status: "queued" | "running" | "succeeded" | "failed";
  stage: string;
  ready?: { b50: BotB50Payload; recorded: boolean };
  result?: {
    recorded?: boolean;
    duplicateOf?: string;
    message: string;
  };
  error?: string;
}

export class WorkersBridgeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

const JSON_TIMEOUT_MS = 20_000;
const MEDIA_TIMEOUT_MS = 30_000;

export class WorkersBridgeClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async verifyBindCode(instance: InstanceRecord, code: string) {
    return this.requestJson<{
      verified: boolean;
      user: { name: string | null; userCode: string | null; rating: number } | null;
    }>(instance, "/api/bot/bind/verify", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
  }

  async getProfile(instance: InstanceRecord) {
    return this.requestJson<{
      userCode: string | null;
      name: string | null;
      rating: number;
    }>(instance, "/api/bot/profile");
  }

  async triggerSync(instance: InstanceRecord) {
    return this.requestJson<{ jobId: string; status: string; job: BotJobPayload }>(
      instance,
      "/api/bot/sync",
      { method: "POST", headers: { "X-B50-Ready": "1" } },
    );
  }

  async getJob(instance: InstanceRecord, jobId: string) {
    return this.requestJson<BotJobPayload>(instance, `/api/bot/jobs/${encodeURIComponent(jobId)}`, {
      headers: { "X-B50-Ready": "1" },
    });
  }

  async getB50(instance: InstanceRecord, options: { ensureCustom?: boolean } = {}) {
    const query = options.ensureCustom ? "?ensureCustom=1" : "";
    return this.requestJson<BotB50Payload>(instance, `/api/bot/b50${query}`, {
      signal: AbortSignal.timeout(options.ensureCustom ? 45_000 : JSON_TIMEOUT_MS),
    });
  }

  async fetchMedia(
    instance: InstanceRecord,
    key: string,
    method: "GET" | "HEAD" = "GET",
    signal?: AbortSignal,
  ): Promise<Response> {
    const encoded = key.split("/").map(encodeURIComponent).join("/");
    const timeout = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
    const response = await this.fetchImpl(`${instance.baseUrl}/api/bot/media/${encoded}`, {
      method,
      headers: {
        authorization: `Bearer ${instance.bridgeSecret}`,
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (signal?.aborted || !response.ok || (method === "GET" && !response.body)) {
      await response.body?.cancel().catch(() => {});
      throw new WorkersBridgeError(`拉取媒体失败（HTTP ${response.status}）`, response.status);
    }
    return response;
  }

  private async requestJson<T>(instance: InstanceRecord, path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${instance.baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${instance.bridgeSecret}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      signal: init.signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const text = await response.text();
    let payload: (T & { error?: string; code?: string }) | undefined;
    try {
      payload = text ? JSON.parse(text) as T & { error?: string; code?: string } : undefined;
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      throw new WorkersBridgeError(
        payload?.error || `实例请求失败（HTTP ${response.status}）`,
        response.status,
        payload?.code,
      );
    }
    return payload as T;
  }
}

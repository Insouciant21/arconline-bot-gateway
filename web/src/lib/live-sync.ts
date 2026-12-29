import {
  safeAccessRedirectUrl,
  type BotItem,
  type GrantItem,
  type WorkerItem,
} from "@/lib/api";

export type LiveSyncStatus = "connecting" | "live" | "reconnecting";

export interface LiveSnapshotPayload {
  version: number;
  reason: string;
  bots: BotItem[];
  workers: WorkerItem[];
  grants: GrantItem[];
}

export interface LiveStreamHandlers {
  onSnapshot: (snapshot: LiveSnapshotPayload) => void;
  onStatusChange: (status: LiveSyncStatus) => void;
  onUnauthorized: (loginUrl?: string | null) => void;
  onAccessForbidden: () => void;
}

const STREAM_WATCHDOG_MS = 65_000;
const BASE_RETRY_MS = 1_500;
const MAX_RETRY_MS = 30_000;

function parseFieldValue(line: string, colonIndex: number): string {
  const raw = line.slice(colonIndex + 1);
  return raw.startsWith(" ") ? raw.slice(1) : raw;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(MAX_RETRY_MS, Math.max(1_000, Math.round(seconds * 1_000)));
}

export function startAdminEventStream(handlers: LiveStreamHandlers): () => void {
  let stopped = false;
  let connected = false;
  let connecting = false;
  let retryAttempt = 0;
  let retryTimer: number | null = null;
  let watchdogTimer: number | null = null;
  let activeController: AbortController | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearWatchdog = () => {
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const bumpWatchdog = (controller: AbortController) => {
    clearWatchdog();
    watchdogTimer = window.setTimeout(() => {
      if (!stopped && activeController === controller) {
        controller.abort();
      }
    }, STREAM_WATCHDOG_MS);
  };

  const scheduleReconnect = (delayOverrideMs?: number | null) => {
    if (stopped || retryTimer !== null) return;
    handlers.onStatusChange("reconnecting");
    const exponential = Math.min(MAX_RETRY_MS, Math.round(BASE_RETRY_MS * Math.pow(1.8, Math.min(retryAttempt, 6))));
    const jitter = Math.floor(Math.random() * 350);
    const delay = delayOverrideMs ?? exponential + jitter;
    retryAttempt += 1;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  const connect = async () => {
    if (stopped || connecting || connected) return;
    clearRetryTimer();
    connecting = true;
    handlers.onStatusChange(retryAttempt === 0 ? "connecting" : "reconnecting");

    const controller = new AbortController();
    activeController = controller;
    let customRetryMs: number | null = null;

    try {
      const response = await fetch("/admin/events", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "manual",
        headers: {
          accept: "text/event-stream",
          "x-requested-with": "XMLHttpRequest",
        },
        signal: controller.signal,
      });

      if (stopped) return;

      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        stopped = true;
        handlers.onUnauthorized(null);
        return;
      }

      if (response.status === 401) {
        const data = (await response.json().catch(() => ({}))) as { loginUrl?: unknown };
        if (stopped) return;
        stopped = true;
        handlers.onUnauthorized(safeAccessRedirectUrl(data.loginUrl));
        return;
      }

      if (response.status === 403) {
        const data = (await response.json().catch(() => ({}))) as { code?: unknown };
        if (stopped) return;
        if (data.code === "ACCESS_FORBIDDEN") {
          stopped = true;
          handlers.onAccessForbidden();
          return;
        }
        throw new Error("Forbidden");
      }

      if (response.status === 429) {
        customRetryMs = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new Error("Rate limited");
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!response.ok || !response.body || !contentType.includes("text/event-stream")) {
        throw new Error(`Unexpected stream response (${response.status})`);
      }

      connecting = false;
      connected = true;
      retryAttempt = 0;
      handlers.onStatusChange("live");
      bumpWatchdog(controller);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventName = "message";
      let dataLines: string[] = [];

      const dispatchFrame = () => {
        if (dataLines.length === 0) {
          eventName = "message";
          return;
        }
        const raw = dataLines.join("\n");
        const currentEvent = eventName;
        eventName = "message";
        dataLines = [];
        if (currentEvent === "snapshot" || currentEvent === "message") {
          try {
            const parsed = JSON.parse(raw) as Partial<LiveSnapshotPayload>;
            if (
              !stopped &&
              Array.isArray(parsed.bots) &&
              Array.isArray(parsed.workers) &&
              Array.isArray(parsed.grants)
            ) {
              handlers.onSnapshot({
                version: typeof parsed.version === "number" ? parsed.version : 0,
                reason: typeof parsed.reason === "string" ? parsed.reason : "snapshot",
                bots: parsed.bots,
                workers: parsed.workers,
                grants: parsed.grants,
              });
            }
          } catch {
            // Ignore malformed SSE payload.
          }
        }
      };

      const processLine = (rawLine: string) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") {
          dispatchFrame();
          return;
        }
        if (line.startsWith(":")) {
          // Heartbeat comment; keep-alive already bumped watchdog.
          return;
        }
        const colonIdx = line.indexOf(":");
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        const value = colonIdx === -1 ? "" : parseFieldValue(line, colonIdx);
        if (field === "event") {
          eventName = value || "message";
        } else if (field === "data") {
          dataLines.push(value);
        }
      };

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        bumpWatchdog(controller);
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          processLine(buffer.slice(0, newlineIdx));
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
        }
      }

      const trailing = decoder.decode();
      if (trailing) {
        buffer += trailing;
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          processLine(buffer.slice(0, newlineIdx));
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
        }
      }
    } catch {
      // Fall through to reconnect unless stopped.
    } finally {
      clearWatchdog();
      if (activeController === controller) {
        activeController = null;
      }
      connecting = false;
      connected = false;
    }

    if (!stopped) {
      scheduleReconnect(customRetryMs);
    }
  };

  const reconnectNow = () => {
    if (stopped || connected || connecting) return;
    clearRetryTimer();
    retryAttempt = 0;
    void connect();
  };

  const onVisibilityChange = () => {
    if (!document.hidden) {
      reconnectNow();
    }
  };

  window.addEventListener("online", reconnectNow);
  document.addEventListener("visibilitychange", onVisibilityChange);
  void connect();

  return () => {
    stopped = true;
    clearRetryTimer();
    clearWatchdog();
    window.removeEventListener("online", reconnectNow);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };
}

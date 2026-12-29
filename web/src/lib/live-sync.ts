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

const CHANNEL_NAME = "gw-admin-live-sync-v1";
const LEADER_LOCK_NAME = "gw-admin-live-sync-leader-v1";
const CONNECT_WATCHDOG_MS = 20_000;
const STREAM_WATCHDOG_MS = 65_000;
const BASE_RETRY_MS = 1_500;
const MAX_RETRY_MS = 30_000;
const TAB_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;

let activeStreamTeardown: (() => void) | null = null;

type SyncBroadcastMessage =
  | { type: "hello" }
  | { type: "state"; status: LiveSyncStatus; snapshot: LiveSnapshotPayload | null }
  | { type: "status"; status: LiveSyncStatus }
  | { type: "snapshot"; snapshot: LiveSnapshotPayload }
  | { type: "unauthorized"; loginUrl: string | null }
  | { type: "access-forbidden" }
  | { type: "nudge-reconnect"; abortStalledHeaders?: boolean }
  | { type: "logout"; senderId: string };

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

export function broadcastAdminLogout(): void {
  // Tear down the initiating tab's own stream silently before notifying siblings so
  // an Access logout redirect in this tab is never cancelled by a self-triggered reload.
  const teardown = activeStreamTeardown;
  activeStreamTeardown = null;
  teardown?.();

  if (typeof BroadcastChannel !== "function") return;
  try {
    const ch = new BroadcastChannel(CHANNEL_NAME);
    ch.postMessage({ type: "logout", senderId: TAB_ID } satisfies SyncBroadcastMessage);
    ch.close();
  } catch {
    // Ignore BroadcastChannel errors in restricted contexts.
  }
}

export function startAdminEventStream(handlers: LiveStreamHandlers): () => void {
  let stopped = false;
  let isLeader = false;
  let connected = false;
  let connecting = false;
  let awaitingHeaders = false;
  let immediateRetry = false;
  let retryAttempt = 0;
  let retryTimer: number | null = null;
  let watchdogTimer: number | null = null;
  let activeController: AbortController | null = null;

  let latestStatus: LiveSyncStatus = "connecting";
  let latestSnapshot: LiveSnapshotPayload | null = null;
  let hasReceivedLiveSnapshot = false;

  const supportsSharedLeader =
    typeof BroadcastChannel === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function";

  let channel: BroadcastChannel | null = null;
  const lockAbort = new AbortController();
  let releaseLeader: (() => void) | null = null;

  const post = (msg: SyncBroadcastMessage) => {
    if (!channel) return;
    try {
      channel.postMessage(msg);
    } catch {
      // Ignore closed channel races during teardown.
    }
  };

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

  const armWatchdog = (controller: AbortController, timeoutMs: number) => {
    clearWatchdog();
    watchdogTimer = window.setTimeout(() => {
      if (!stopped && activeController === controller) {
        controller.abort();
      }
    }, timeoutMs);
  };

  const emitStatus = (status: LiveSyncStatus, broadcast = true) => {
    if (stopped) return;
    latestStatus = status;
    handlers.onStatusChange(status);
    if (broadcast && isLeader) {
      post({ type: "status", status });
    }
  };

  const emitSnapshot = (snapshot: LiveSnapshotPayload, broadcast = true) => {
    if (stopped) return;
    hasReceivedLiveSnapshot = true;
    latestSnapshot = snapshot;
    handlers.onSnapshot(snapshot);
    if (broadcast && isLeader) {
      post({ type: "snapshot", snapshot });
    }
  };

  const haltAndRelease = () => {
    stopped = true;
    if (activeStreamTeardown === haltAndRelease) {
      activeStreamTeardown = null;
    }
    clearRetryTimer();
    clearWatchdog();
    lockAbort.abort();
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    if (releaseLeader) {
      const fn = releaseLeader;
      releaseLeader = null;
      fn();
    }
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (channel) {
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
      channel = null;
    }
  };

  const scheduleReconnect = (delayOverrideMs?: number | null) => {
    if (stopped || !isLeader || retryTimer !== null) return;
    if (!supportsSharedLeader && document.hidden) return;
    emitStatus("reconnecting");
    const exponential = Math.min(MAX_RETRY_MS, Math.round(BASE_RETRY_MS * Math.pow(1.8, Math.min(retryAttempt, 6))));
    const jitter = Math.floor(Math.random() * 350);
    const delay = delayOverrideMs !== undefined && delayOverrideMs !== null ? delayOverrideMs : exponential + jitter;
    retryAttempt += 1;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  const connect = async () => {
    if (stopped || !isLeader || connecting || connected) return;
    if (!supportsSharedLeader && document.hidden) return;
    clearRetryTimer();
    connecting = true;
    awaitingHeaders = true;
    immediateRetry = false;
    emitStatus(retryAttempt === 0 ? "connecting" : "reconnecting");

    const controller = new AbortController();
    activeController = controller;
    let customRetryMs: number | null = null;

    // Cover both initial response-header stalls and idle mid-stream disconnects.
    armWatchdog(controller, CONNECT_WATCHDOG_MS);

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

      awaitingHeaders = false;
      if (stopped) return;

      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        post({ type: "unauthorized", loginUrl: null });
        haltAndRelease();
        handlers.onUnauthorized(null);
        return;
      }

      if (response.status === 401) {
        const data = (await response.json().catch(() => ({}))) as { loginUrl?: unknown };
        if (stopped) return;
        const loginUrl = safeAccessRedirectUrl(data.loginUrl);
        post({ type: "unauthorized", loginUrl });
        haltAndRelease();
        handlers.onUnauthorized(loginUrl);
        return;
      }

      if (response.status === 403) {
        const data = (await response.json().catch(() => ({}))) as { code?: unknown };
        if (stopped) return;
        if (data.code === "ACCESS_FORBIDDEN") {
          post({ type: "access-forbidden" });
          haltAndRelease();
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
      emitStatus("live");
      armWatchdog(controller, STREAM_WATCHDOG_MS);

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
              emitSnapshot({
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
          // Heartbeat comment; keep-alive already reset watchdog.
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
        armWatchdog(controller, STREAM_WATCHDOG_MS);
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
      awaitingHeaders = false;
      connecting = false;
      connected = false;
      latestSnapshot = null;
    }

    if (!stopped && isLeader) {
      if (immediateRetry) {
        immediateRetry = false;
        retryAttempt = 0;
        scheduleReconnect(0);
      } else {
        scheduleReconnect(customRetryMs);
      }
    }
  };

  const reconnectNow = (abortStalledHeaders = false) => {
    if (stopped) return;
    if (!isLeader) {
      if (abortStalledHeaders || latestStatus !== "live") {
        post({ type: "nudge-reconnect", abortStalledHeaders });
      }
      return;
    }
    if (abortStalledHeaders && awaitingHeaders && activeController) {
      immediateRetry = true;
      activeController.abort();
      return;
    }
    if (connected || connecting) return;
    clearRetryTimer();
    retryAttempt = 0;
    void connect();
  };

  const onOnline = () => {
    reconnectNow(true);
  };

  const onVisibilityChange = () => {
    if (document.hidden) {
      // Fallback for browsers without shared leader locks: pause background streams so
      // inactive tabs never hold HTTP/1.1 connection slots open.
      if (!supportsSharedLeader) {
        clearRetryTimer();
        clearWatchdog();
        if (activeController) {
          activeController.abort();
          activeController = null;
        }
      }
      return;
    }
    reconnectNow(false);
  };

  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibilityChange);

  if (supportsSharedLeader) {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event: MessageEvent<SyncBroadcastMessage>) => {
      if (stopped) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      switch (msg.type) {
        case "hello":
          if (isLeader) {
            post({
              type: "state",
              status: latestStatus,
              snapshot: connected ? latestSnapshot : null,
            });
          }
          break;
        case "state":
          if (!isLeader) {
            emitStatus(msg.status, false);
            if (msg.snapshot && !hasReceivedLiveSnapshot) {
              emitSnapshot(msg.snapshot, false);
            }
          }
          break;
        case "status":
          if (!isLeader) {
            emitStatus(msg.status, false);
          }
          break;
        case "snapshot":
          if (!isLeader) {
            emitSnapshot(msg.snapshot, false);
          }
          break;
        case "unauthorized":
          haltAndRelease();
          handlers.onUnauthorized(msg.loginUrl);
          break;
        case "access-forbidden":
          haltAndRelease();
          handlers.onAccessForbidden();
          break;
        case "logout":
          if (msg.senderId === TAB_ID) break;
          haltAndRelease();
          handlers.onUnauthorized(null);
          break;
        case "nudge-reconnect":
          if (isLeader) {
            reconnectNow(Boolean(msg.abortStalledHeaders));
          }
          break;
      }
    };

    post({ type: "hello" });

    void navigator.locks
      .request(LEADER_LOCK_NAME, { signal: lockAbort.signal }, async () => {
        if (stopped) return;
        isLeader = true;
        const hold = new Promise<void>((resolve) => {
          releaseLeader = resolve;
        });
        void connect();
        await hold;
      })
      .catch(() => {
        // Lock acquisition aborted on unmount/logout; ignore.
      });
  } else {
    isLeader = true;
    void connect();
  }

  activeStreamTeardown = haltAndRelease;
  return haltAndRelease;
}

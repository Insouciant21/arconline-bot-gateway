import type { QqWebhookPayload } from "../adapters/qq.js";
import type { QqCredentials } from "../protocol/types.js";
import type { QqApiClient } from "./client.js";
import type { QqTokenManager } from "./token.js";

// Public guild AT messages only. Direct messages and private-domain intents require QQ approval.
const DEFAULT_INTENTS = 1 << 30;

export function connectQqWebSocket(options: {
  credentials: QqCredentials;
  client: QqApiClient;
  tokens: QqTokenManager;
  onDispatch: (event: QqWebhookPayload, userId?: string) => void;
  onState: (code: string, failed?: boolean) => void;
  openSocket?: (url: string) => WebSocket;
}): () => void {
  const { credentials, client, tokens, onDispatch, onState } = options;
  let stopped = false;
  let failures = 0;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let sessionId: string | undefined;
  let sequence: number | null = null;
  let userId: string | undefined;

  const clearTimers = () => {
    clearTimeout(timer);
    clearInterval(heartbeat);
  };
  const schedule = (delay: number) => {
    if (stopped) return;
    clearTimers();
    timer = setTimeout(() => void connect(), delay);
    timer.unref();
  };
  const backoff = () => Math.min(60_000, 1_000 * 2 ** Math.min(failures++, 6)) + Math.floor(Math.random() * 500);

  async function connect() {
    try {
      const gateway = await client.openApi<{ url?: string }>(credentials, "GET", "/gateway");
      const token = await tokens.getAccessToken(credentials.appId, credentials.clientSecret);
      if (stopped) return;
      const url = typeof gateway.url === "string" ? URL.parse(gateway.url) : null;
      if (!url || url.protocol !== "wss:" || !["api.bot.qq.com", "api.sgroup.qq.com"].includes(url.hostname) || url.username || url.password || url.port) {
        throw new Error("QQ returned an invalid WebSocket gateway");
      }
      const active = options.openSocket?.(url.href) ?? new WebSocket(url.href);
      socket = active;
      let hello = false;
      let waitingForHeartbeat = false;
      const resetSession = () => { sessionId = undefined; sequence = null; userId = undefined; };
      const send = (op: number, d: unknown) => {
        if (active.readyState === WebSocket.OPEN) active.send(JSON.stringify({ op, d }));
      };
      const beat = () => {
        if (waitingForHeartbeat) active.close();
        else {
          waitingForHeartbeat = true;
          send(1, sequence);
        }
      };
      timer = setTimeout(() => active.close(), 20_000);
      timer.unref();
      active.addEventListener("close", (event) => {
        if (stopped || socket !== active) return;
        socket = undefined;
        clearTimers();
        onState(`QQ_WS_CLOSE_${event.code}`, true);
        if (event.code === 4914 || event.code === 4915) return;
        if ([4004, 4006, 4007].includes(event.code) || (event.code >= 4900 && event.code <= 4913)) {
          resetSession();
          tokens.invalidate(credentials.appId);
        }
        schedule(event.code === 4008 ? 60_000 : backoff());
      });
      active.addEventListener("message", (event) => {
        if (stopped || socket !== active || typeof event.data !== "string") return;
        try {
          const frame = JSON.parse(event.data) as QqWebhookPayload;
          switch (frame?.op) {
            case 10: {
              const interval = frame.d?.heartbeat_interval;
              if (hello || typeof interval !== "number" || !Number.isSafeInteger(interval) || interval < 1000 || interval > 180_000) {
                active.close();
                return;
              }
              hello = true;
              if (sessionId && sequence !== null) send(6, { token: `QQBot ${token}`, session_id: sessionId, seq: sequence });
              else send(2, { token: `QQBot ${token}`, intents: credentials.webSocketIntents ?? DEFAULT_INTENTS, shard: [0, 1] });
              heartbeat = setInterval(beat, interval);
              heartbeat.unref();
              break;
            }
            case 0: {
              if (frame.t === "READY") {
                sessionId = typeof frame.d?.session_id === "string" ? frame.d.session_id : undefined;
                const user = frame.d?.user as { id?: unknown } | undefined;
                userId = typeof user?.id === "string" ? user.id : undefined;
              }
              if (frame.t === "READY" || frame.t === "RESUMED") {
                clearTimeout(timer);
                failures = 0;
                onState(frame.t === "READY" ? "QQ_WS_READY" : "QQ_WS_RESUMED");
              } else if (sessionId) onDispatch(frame, userId);
              if (typeof frame.s === "number" && Number.isSafeInteger(frame.s)) sequence = frame.s;
              break;
            }
            case 1: send(1, sequence); break;
            case 7: active.close(); break;
            case 9: resetSession(); active.close(); break;
            case 11: waitingForHeartbeat = false; break;
          }
        } catch {
          onState("QQ_WS_DISPATCH_FAILED", true);
          active.close();
        }
      });
    } catch {
      if (stopped) return;
      onState("QQ_WS_CONNECT_FAILED", true);
      schedule(backoff());
    }
  }

  void connect();
  return () => {
    stopped = true;
    clearTimers();
    socket?.close();
    socket = undefined;
  };
}

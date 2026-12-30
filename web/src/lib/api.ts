import { M3eSnackbar } from "@m3e/web/snackbar";

export type Platform = "qq" | "telegram";
export type Scene = "c2c" | "group" | "channel" | "channelDm";
export type InboundMode = "commands" | "default" | "exclusive" | "disabled";

interface RuntimeStatus<T extends string> {
  state: T;
  checkedAt: string;
  code?: string;
  latencyMs?: number;
}

export interface BotItem {
  id: string;
  platform: Platform;
  label: string | null;
  meta: { appId?: string; botUsername?: string; extendedReplyGroups?: string[]; useWebSocket?: boolean; webSocketIntents?: number };
  enabled: boolean;
  runtime?: RuntimeStatus<"connecting" | "connected" | "reconnecting" | "stopped">;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerCommandSpec {
  name: string;
  aliases?: string[];
  description?: string;
  usage?: string;
  scenes?: Scene[];
}

export interface WorkerManifest {
  name?: string;
  description?: string;
  namespace?: string;
  commands: WorkerCommandSpec[];
  events?: string[];
}

export interface WorkerItem {
  id: string;
  name: string;
  description: string | null;
  endpointUrl: string | null;
  manifest: WorkerManifest | null;
  enabled: boolean;
  builtIn?: boolean;
  health?: RuntimeStatus<"healthy" | "degraded" | "unreachable">;
  signingOverlapUntil?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerAlertTarget {
  scene: "c2c" | "group";
  targetId: string;
}

export interface GrantItem {
  botId: string;
  workerId: string;
  enabled: boolean;
  inboundMode: InboundMode;
  commandPrefix: string | null;
  exposeAliases: boolean;
  allowedScenes: Scene[];
  allowProactive: boolean;
  allowManage: boolean;
  proactiveScenes: Scene[];
  alertTarget?: WorkerAlertTarget;
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedCommandRoute {
  trigger: string;
  kind: "prefix" | "alias";
  workerId: string;
  workerName: string;
  commandName?: string | null;
  description: string;
  usage?: string;
  scenes: Scene[];
  priority?: number;
}

export interface RouteConflict {
  trigger: string;
  scene?: Scene;
  winnerWorkerId: string;
  shadowedWorkerId: string;
}

export interface RoutingPreview {
  routes: ResolvedCommandRoute[];
  defaultWorkerId: string | null;
  conflicts: RouteConflict[];
  platformCommands?: Array<{ command: string; description: string }>;
}

export interface SessionInfo {
  authenticated: boolean;
  publicBaseUrl: string | null;
  authMode?: "access" | "password";
  platforms?: Platform[];
}

export interface PingResult {
  ok: boolean;
  text: string;
  latencyMs?: number;
}

export const MODE_LABELS: Record<InboundMode, string> = {
  commands: "指令路由",
  default: "默认兜底",
  exclusive: "独占路由",
  disabled: "仅出站",
};

export const MODE_DESCRIPTIONS: Record<InboundMode, string> = {
  commands: "按前缀与别名分发",
  default: "指令路由 + 未命中消息兜底",
  exclusive: "独占所选场景，屏蔽其他 Worker",
  disabled: "仅允许主动推送，不接收指令",
};

export const MODE_ICONS: Record<InboundMode, string> = {
  commands: "terminal",
  default: "alt_route",
  exclusive: "stars",
  disabled: "notifications_active",
};

export const SCENE_LABELS: Record<Scene, string> = {
  c2c: "私聊",
  group: "群聊",
  channel: "频道",
  channelDm: "频道私信",
};

export function scenesForPlatform(platform: Platform): Scene[] {
  return platform === "qq" ? ["c2c", "group", "channel", "channelDm"] : ["c2c", "group", "channel"];
}

export const PLATFORM_LABELS: Record<Platform, string> = {
  qq: "QQ Official",
  telegram: "Telegram",
};

export function safeAccessRedirectUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || !url.pathname.startsWith("/cdn-cgi/access/login/")) return null;
    if (window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/")) {
      url.searchParams.set("redirect_url", "/admin");
    }
    return url.toString();
  } catch {
    return null;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      "x-requested-with": "XMLHttpRequest",
      ...init.headers,
    },
  });
  const data = (await response.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
    loginUrl?: unknown;
  };
  if (!response.ok) {
    if (response.status === 401) {
      const target = safeAccessRedirectUrl(data.loginUrl);
      if (target) {
        if (target !== window.location.href) window.location.assign(target);
        const err = new Error("正在跳转 Cloudflare Access 登录…") as Error & { status?: number };
        err.status = 401;
        throw err;
      }
    }
    if (response.status === 403 && data.code === "ACCESS_FORBIDDEN") {
      window.location.reload();
    }
    const err = new Error(data.error || `请求失败 (${response.status})`) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  return data;
}

export function notify(message: string, duration = 3400): void {
  try {
    M3eSnackbar.open(message, true, { duration, closeLabel: "关闭" });
  } catch {
    // Fallback ignored if invoked before custom element registration.
  }
}

export async function copyToClipboard(text: string, successMessage = "已复制到剪贴板"): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    notify(successMessage, 2400);
    return true;
  } catch {
    notify("剪贴板不可用，请手动选择复制", 3200);
    return false;
  }
}

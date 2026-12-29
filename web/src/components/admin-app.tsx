import * as React from "react";
import {
  Activity,
  Bot,
  Check,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { BrandMark } from "@/components/brand-mark";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

type Platform = "qq" | "telegram";
type Scene = "c2c" | "group";
type InboundMode = "commands" | "default" | "exclusive" | "disabled";

interface BotItem {
  id: string;
  platform: Platform;
  label: string | null;
  meta: { appId?: string; botUsername?: string };
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface WorkerCommandSpec {
  name: string;
  aliases?: string[];
  description?: string;
  usage?: string;
  scenes?: Scene[];
}

interface WorkerManifest {
  name?: string;
  description?: string;
  namespace?: string;
  commands: WorkerCommandSpec[];
}

interface WorkerItem {
  id: string;
  name: string;
  description: string | null;
  endpointUrl: string | null;
  manifest: WorkerManifest | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface GrantItem {
  botId: string;
  workerId: string;
  enabled: boolean;
  inboundMode: InboundMode;
  commandPrefix: string | null;
  exposeAliases: boolean;
  allowedScenes: Scene[];
  allowProactive: boolean;
  proactiveScenes: Scene[];
  priority: number;
  createdAt: string;
  updatedAt: string;
}

interface RoutingPreview {
  routes: Array<{
    trigger: string;
    kind: "prefix" | "alias";
    workerId: string;
    workerName: string;
    description: string;
    scenes: Scene[];
  }>;
  defaultWorkerId: string | null;
  conflicts: Array<{ trigger: string; winnerWorkerId: string; shadowedWorkerId: string }>;
}

interface SessionInfo {
  authenticated: boolean;
  publicBaseUrl: string | null;
  authMode?: "access" | "password";
  platforms?: Platform[];
}

interface BannerNotice {
  text: string;
  ok: boolean;
}

function safeAccessRedirectUrl(raw: unknown): string | null {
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

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      "x-requested-with": "XMLHttpRequest",
      ...init.headers,
    },
  });
  const data = await response.json().catch(() => ({})) as T & { error?: string; code?: string; loginUrl?: unknown };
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

const MODE_LABELS: Record<InboundMode, string> = {
  commands: "指令路由",
  default: "默认兜底",
  exclusive: "独占路由",
  disabled: "仅出站",
};

export function AdminApp() {
  const [checkingSession, setCheckingSession] = React.useState(true);
  const [redirectingToLogin, setRedirectingToLogin] = React.useState(false);
  const [session, setSession] = React.useState<SessionInfo | null>(null);
  const [bots, setBots] = React.useState<BotItem[]>([]);
  const [workers, setWorkers] = React.useState<WorkerItem[]>([]);
  const [grants, setGrants] = React.useState<GrantItem[]>([]);
  const [refreshing, setRefreshing] = React.useState(false);

  const [loginSecret, setLoginSecret] = React.useState("");
  const [loginError, setLoginError] = React.useState("");
  const [loginPending, setLoginPending] = React.useState(false);

  const [botNotice, setBotNotice] = React.useState<BannerNotice | null>(null);
  const [workerNotice, setWorkerNotice] = React.useState<BannerNotice | null>(null);
  const [grantNotice, setGrantNotice] = React.useState<BannerNotice | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [pingResults, setPingResults] = React.useState<Record<string, BannerNotice>>({});

  // Bot modal
  const [botModalOpen, setBotModalOpen] = React.useState(false);
  const [editingBot, setEditingBot] = React.useState<BotItem | null>(null);
  const [botId, setBotId] = React.useState("");
  const [botPlatform, setBotPlatform] = React.useState<Platform>("qq");
  const [botLabel, setBotLabel] = React.useState("");
  const [botEnabled, setBotEnabled] = React.useState(true);
  const [qqAppId, setQqAppId] = React.useState("");
  const [qqSecret, setQqSecret] = React.useState("");
  const [tgToken, setTgToken] = React.useState("");
  const [tgSecret, setTgSecret] = React.useState("");
  const [tgUsername, setTgUsername] = React.useState("");
  const [botSaving, setBotSaving] = React.useState(false);
  const [botModalError, setBotModalError] = React.useState("");

  // Bot route preview modal
  const [routePreviewBot, setRoutePreviewBot] = React.useState<BotItem | null>(null);
  const [routePreview, setRoutePreview] = React.useState<RoutingPreview | null>(null);

  // Worker modal
  const [workerModalOpen, setWorkerModalOpen] = React.useState(false);
  const [editingWorker, setEditingWorker] = React.useState<WorkerItem | null>(null);
  const [workerId, setWorkerId] = React.useState("");
  const [workerName, setWorkerName] = React.useState("");
  const [workerDesc, setWorkerDesc] = React.useState("");
  const [workerUrl, setWorkerUrl] = React.useState("");
  const [workerSignSecret, setWorkerSignSecret] = React.useState("");
  const [workerEnabled, setWorkerEnabled] = React.useState(true);
  const [workerSaving, setWorkerSaving] = React.useState(false);
  const [workerModalError, setWorkerModalError] = React.useState("");

  // One-time revealed credentials modal
  const [revealedSecret, setRevealedSecret] = React.useState<{
    title: string;
    workerId: string;
    apiToken: string;
    signingSecret?: string;
  } | null>(null);

  // Grant modal
  const [grantModalOpen, setGrantModalOpen] = React.useState(false);
  const [grantBotId, setGrantBotId] = React.useState("");
  const [grantWorkerId, setGrantWorkerId] = React.useState("");
  const [grantMode, setGrantMode] = React.useState<InboundMode>("commands");
  const [grantPrefix, setGrantPrefix] = React.useState("");
  const [grantExposeAliases, setGrantExposeAliases] = React.useState(true);
  const [grantAllowC2C, setGrantAllowC2C] = React.useState(true);
  const [grantAllowGroup, setGrantAllowGroup] = React.useState(false);
  const [grantProactive, setGrantProactive] = React.useState(false);
  const [grantProactiveC2C, setGrantProactiveC2C] = React.useState(true);
  const [grantProactiveGroup, setGrantProactiveGroup] = React.useState(false);
  const [grantPriority, setGrantPriority] = React.useState("100");
  const [grantEnabled, setGrantEnabled] = React.useState(true);
  const [grantSaving, setGrantSaving] = React.useState(false);
  const [grantModalError, setGrantModalError] = React.useState("");

  // Confirm modal
  const [confirmState, setConfirmState] = React.useState<{
    title: string;
    description: string;
    actionLabel: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmPending, setConfirmPending] = React.useState(false);

  const loadDashboard = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const [sess, botsRes, workersRes, grantsRes] = await Promise.all([
        apiFetch<SessionInfo>("/admin/session"),
        apiFetch<{ bots: BotItem[] }>("/admin/bots"),
        apiFetch<{ workers: WorkerItem[] }>("/admin/workers"),
        apiFetch<{ grants: GrantItem[] }>("/admin/grants"),
      ]);
      setSession(sess);
      setBots(botsRes.bots);
      setWorkers(workersRes.workers);
      setGrants(grantsRes.grants);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401) {
        if (error instanceof Error && error.message === "正在跳转 Cloudflare Access 登录…") {
          setRedirectingToLogin(true);
        } else {
          setSession(null);
        }
      } else {
        setBotNotice({ text: error instanceof Error ? error.message : "加载数据失败", ok: false });
      }
    } finally {
      setCheckingSession(false);
      setRefreshing(false);
    }
  }, []);

  React.useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    } catch {
      // Clipboard may be unavailable in insecure origins.
    }
  }

  async function handleLogin(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginError("");
    if (!loginSecret.trim()) {
      setLoginError("请输入 ADMIN_SECRET");
      return;
    }
    setLoginPending(true);
    try {
      await apiFetch("/admin/login", {
        method: "POST",
        body: JSON.stringify({ secret: loginSecret.trim() }),
      });
      setLoginSecret("");
      await loadDashboard();
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : "登录失败");
    } finally {
      setLoginPending(false);
    }
  }

  async function handleLogout() {
    try {
      const res = await apiFetch<{ ok: boolean; redirectTo?: string }>("/admin/logout", { method: "POST" });
      if (res.redirectTo) {
        window.location.assign(res.redirectTo);
        return;
      }
    } catch {
      // Fall through to clearing local state.
    }
    setSession(null);
  }

  function openNewBotModal() {
    setEditingBot(null);
    setBotId("");
    setBotPlatform("qq");
    setBotLabel("");
    setBotEnabled(true);
    setQqAppId("");
    setQqSecret("");
    setTgToken("");
    setTgSecret("");
    setTgUsername("");
    setBotModalError("");
    setBotModalOpen(true);
  }

  function openEditBotModal(bot: BotItem) {
    setEditingBot(bot);
    setBotId(bot.id);
    setBotPlatform(bot.platform);
    setBotLabel(bot.label ?? "");
    setBotEnabled(bot.enabled);
    setQqAppId(bot.meta.appId ?? "");
    setQqSecret("");
    setTgToken("");
    setTgSecret("");
    setTgUsername(bot.meta.botUsername ?? "");
    setBotModalError("");
    setBotModalOpen(true);
  }

  async function handleSaveBot(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setBotModalError("");
    setBotSaving(true);
    try {
      const credentials = botPlatform === "qq"
        ? {
            ...(qqAppId.trim() ? { appId: qqAppId.trim() } : {}),
            ...(qqSecret.trim() ? { clientSecret: qqSecret.trim() } : {}),
          }
        : {
            ...(tgToken.trim() ? { botToken: tgToken.trim() } : {}),
            ...(tgSecret.trim() ? { webhookSecret: tgSecret.trim() } : {}),
            ...(tgUsername.trim() ? { botUsername: tgUsername.trim() } : {}),
          };

      if (editingBot) {
        await apiFetch(`/admin/bots/${encodeURIComponent(editingBot.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            label: botLabel.trim() || null,
            enabled: botEnabled,
            ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
          }),
        });
        setBotNotice({ text: `已更新 Bot「${editingBot.id}」`, ok: true });
      } else {
        await apiFetch("/admin/bots", {
          method: "POST",
          body: JSON.stringify({
            id: botId.trim(),
            platform: botPlatform,
            label: botLabel.trim() || null,
            enabled: botEnabled,
            credentials,
          }),
        });
        setBotNotice({ text: `已注册 ${botPlatform.toUpperCase()} Bot「${botId.trim()}」`, ok: true });
      }
      setBotModalOpen(false);
      await loadDashboard();
    } catch (error) {
      setBotModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setBotSaving(false);
    }
  }

  async function handleSyncBot(bot: BotItem) {
    setBusyKey(`sync:${bot.id}`);
    setBotNotice(null);
    try {
      const res = await apiFetch<{ ok: boolean; webhookSynced?: boolean; commandsSynced?: number; detail?: string }>(
        `/admin/bots/${encodeURIComponent(bot.id)}/sync`,
        { method: "POST" },
      );
      setBotNotice({
        text: res.detail || `已同步「${bot.id}」：Webhook ${res.webhookSynced ? "已注册" : "已跳过"}，指令菜单 ${res.commandsSynced ?? 0} 条。`,
        ok: true,
      });
    } catch (error) {
      setBotNotice({ text: error instanceof Error ? error.message : "同步失败", ok: false });
    } finally {
      setBusyKey(null);
    }
  }

  async function openRoutePreview(bot: BotItem) {
    setRoutePreviewBot(bot);
    setRoutePreview(null);
    try {
      const data = await apiFetch<RoutingPreview>(`/admin/bots/${encodeURIComponent(bot.id)}/routes`);
      setRoutePreview(data);
    } catch (error) {
      setBotNotice({ text: error instanceof Error ? error.message : "加载路由失败", ok: false });
      setRoutePreviewBot(null);
    }
  }

  function openNewWorkerModal() {
    setEditingWorker(null);
    setWorkerId("");
    setWorkerName("");
    setWorkerDesc("");
    setWorkerUrl("");
    setWorkerSignSecret("");
    setWorkerEnabled(true);
    setWorkerModalError("");
    setWorkerModalOpen(true);
  }

  function openEditWorkerModal(worker: WorkerItem) {
    setEditingWorker(worker);
    setWorkerId(worker.id);
    setWorkerName(worker.name);
    setWorkerDesc(worker.description ?? "");
    setWorkerUrl(worker.endpointUrl ?? "");
    setWorkerSignSecret("");
    setWorkerEnabled(worker.enabled);
    setWorkerModalError("");
    setWorkerModalOpen(true);
  }

  async function handleSaveWorker(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setWorkerModalError("");
    setWorkerSaving(true);
    try {
      if (editingWorker) {
        await apiFetch(`/admin/workers/${encodeURIComponent(editingWorker.id)}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: workerName.trim(),
            description: workerDesc.trim() || null,
            endpointUrl: workerUrl.trim() || null,
            enabled: workerEnabled,
            ...(workerSignSecret.trim() ? { signingSecret: workerSignSecret.trim() } : {}),
          }),
        });
        setWorkerNotice({ text: `已更新 Worker「${editingWorker.id}」`, ok: true });
      } else {
        const res = await apiFetch<{
          worker: WorkerItem;
          credentials: { apiToken: string; signingSecret: string };
        }>("/admin/workers", {
          method: "POST",
          body: JSON.stringify({
            id: workerId.trim(),
            name: workerName.trim(),
            description: workerDesc.trim() || null,
            endpointUrl: workerUrl.trim() || null,
            enabled: workerEnabled,
            ...(workerSignSecret.trim() ? { signingSecret: workerSignSecret.trim() } : {}),
          }),
        });
        setRevealedSecret({
          title: `Worker「${res.worker.id}」凭据（仅展示一次）`,
          workerId: res.worker.id,
          apiToken: res.credentials.apiToken,
          signingSecret: res.credentials.signingSecret,
        });
        setWorkerNotice({ text: `已注册 Worker「${res.worker.id}」`, ok: true });
      }
      setWorkerModalOpen(false);
      await loadDashboard();
    } catch (error) {
      setWorkerModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setWorkerSaving(false);
    }
  }

  async function handlePingWorker(worker: WorkerItem) {
    setBusyKey(`ping:${worker.id}`);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>(`/admin/workers/${encodeURIComponent(worker.id)}/ping`, {
        method: "POST",
      });
      setPingResults((prev) => ({ ...prev, [worker.id]: { text: res.message, ok: res.ok } }));
      if (res.ok) await loadDashboard();
    } catch (error) {
      setPingResults((prev) => ({
        ...prev,
        [worker.id]: { text: error instanceof Error ? error.message : "探测失败", ok: false },
      }));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRotateToken(worker: WorkerItem) {
    setBusyKey(`rotate:${worker.id}`);
    try {
      const res = await apiFetch<{ apiToken: string }>(
        `/admin/workers/${encodeURIComponent(worker.id)}/rotate-token`,
        { method: "POST" },
      );
      setRevealedSecret({
        title: `Worker「${worker.id}」新 API Token（仅展示一次）`,
        workerId: worker.id,
        apiToken: res.apiToken,
      });
    } catch (error) {
      setWorkerNotice({ text: error instanceof Error ? error.message : "轮换失败", ok: false });
    } finally {
      setBusyKey(null);
    }
  }

  function openGrantModal(existing?: GrantItem) {
    setGrantBotId(existing?.botId ?? bots[0]?.id ?? "");
    setGrantWorkerId(existing?.workerId ?? workers[0]?.id ?? "");
    setGrantMode(existing?.inboundMode ?? "commands");
    setGrantPrefix(existing?.commandPrefix ?? "");
    setGrantExposeAliases(existing?.exposeAliases ?? true);
    setGrantAllowC2C(existing ? existing.allowedScenes.includes("c2c") : true);
    setGrantAllowGroup(existing ? existing.allowedScenes.includes("group") : false);
    setGrantProactive(existing?.allowProactive ?? false);
    setGrantProactiveC2C(existing ? existing.proactiveScenes.includes("c2c") : true);
    setGrantProactiveGroup(existing ? existing.proactiveScenes.includes("group") : false);
    setGrantPriority(String(existing?.priority ?? 100));
    setGrantEnabled(existing?.enabled ?? true);
    setGrantModalError("");
    setGrantModalOpen(true);
  }

  async function handleSaveGrant(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setGrantModalError("");
    if (!grantBotId || !grantWorkerId) {
      setGrantModalError("请先选择 Bot 与 Worker");
      return;
    }
    const allowedScenes: Scene[] = [];
    if (grantAllowC2C) allowedScenes.push("c2c");
    if (grantAllowGroup) allowedScenes.push("group");
    if (allowedScenes.length === 0) {
      setGrantModalError("入站允许场景至少选择私聊或群聊之一");
      return;
    }
    const proactiveScenes: Scene[] = [];
    if (grantProactiveC2C) proactiveScenes.push("c2c");
    if (grantProactiveGroup) proactiveScenes.push("group");
    if (grantProactive && proactiveScenes.length === 0) {
      setGrantModalError("启用主动推送时，至少选择私聊或群聊场景之一");
      return;
    }
    const parsedPriority = grantPriority.trim() === "" ? 100 : Number(grantPriority.trim());
    if (!Number.isSafeInteger(parsedPriority) || parsedPriority < 0 || parsedPriority > 10000) {
      setGrantModalError("优先级必须是 0 到 10000 之间的整数");
      return;
    }

    setGrantSaving(true);
    try {
      await apiFetch(`/admin/grants/${encodeURIComponent(grantBotId)}/${encodeURIComponent(grantWorkerId)}`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: grantEnabled,
          inboundMode: grantMode,
          commandPrefix: grantPrefix.trim() || null,
          exposeAliases: grantExposeAliases,
          allowedScenes,
          allowProactive: grantProactive,
          proactiveScenes: grantProactive ? proactiveScenes : ["c2c"],
          priority: parsedPriority,
        }),
      });
      setGrantModalOpen(false);
      setGrantNotice({ text: `已保存可见性规则：${grantBotId} ↔ ${grantWorkerId}`, ok: true });
      await loadDashboard();
    } catch (error) {
      setGrantModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setGrantSaving(false);
    }
  }

  const webhookUrlFor = (bot: BotItem) => {
    const base = session?.publicBaseUrl || window.location.origin;
    return `${base}/webhooks/${bot.platform}/${bot.id}`;
  };

  if (checkingSession || redirectingToLogin) {
    return (
      <div className="auth-shell">
        <div className="auth-content">
          <Loader2 className="spin" size={26} />
          <p className="auth-hint">{redirectingToLogin ? "正在跳转 Cloudflare Access 登录…" : "正在验证会话…"}</p>
        </div>
      </div>
    );
  }

  if (!session?.authenticated) {
    return (
      <div className="auth-shell">
        <div className="auth-grid" />
        <header className="auth-topbar">
          <div className="brand">
            <BrandMark />
            <div className="brand-lockup">
              <div>
                <span className="brand-wordmark">BOT GATEWAY</span>
                <small>MULTI-PLATFORM HUB</small>
              </div>
            </div>
          </div>
          <span className="auth-locale">GATEWAY ADMIN</span>
        </header>
        <main className="auth-content">
          <div className="hexagon-title">ADMIN AUTHENTICATION</div>
          <section className="auth-panel">
            <div className="auth-panel-heading">
              <p className="auth-eyebrow">
                <ShieldCheck size={14} />
                GATEWAY CONSOLE
              </p>
              <span className="auth-index">V1 PROTOCOL</span>
            </div>
            <h1>登录网关管理台</h1>
            <p className="auth-description">管理聊天机器人（Bots）、后端能力提供方（Workers）及二者之间的可见性与路由矩阵。</p>
            <form className="login-form" onSubmit={handleLogin}>
              <label className="login-field">
                <span>
                  <KeyRound size={12} />
                  ADMIN_SECRET
                </span>
                <input
                  type="password"
                  autoComplete="current-password"
                  placeholder="输入部署配置的 ADMIN_SECRET"
                  value={loginSecret}
                  onChange={(e) => setLoginSecret(e.target.value)}
                />
              </label>
              {loginError ? <p className="login-error">{loginError}</p> : null}
              <Button type="submit" size="lg" className="login-submit" disabled={loginPending}>
                {loginPending ? <Loader2 className="spin" size={15} /> : <KeyRound size={15} />}
                {loginPending ? "正在验证…" : "进入控制台"}
              </Button>
            </form>
            <div className="auth-panel-foot">
              <span>BOTS · WORKERS · GRANTS</span>
              <span>HTTPONLY SESSION</span>
            </div>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <BrandMark />
          <div className="brand-lockup">
            <div>
              <span className="brand-wordmark">BOT GATEWAY</span>
              <small>BOTS ↔ WORKERS ROUTING HUB</small>
            </div>
          </div>
        </div>
        <div className="topbar-right">
          <Button variant="secondary" size="sm" onClick={() => void loadDashboard()} disabled={refreshing}>
            <RefreshCw size={13} className={refreshing ? "spin" : ""} />
            刷新
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void handleLogout()}>
            <LogOut size={13} />
            退出
          </Button>
        </div>
      </header>

      <main className="app-content">
        <section className="kpi-grid">
          <div className="kpi-card">
            <span><Bot size={12} /> BOTS</span>
            <strong>{bots.length}</strong>
          </div>
          <div className="kpi-card accent">
            <span><Server size={12} /> WORKERS</span>
            <strong>{workers.length}</strong>
          </div>
          <div className="kpi-card">
            <span><Link2 size={12} /> VISIBILITY GRANTS</span>
            <strong>{grants.length}</strong>
          </div>
          <div className="kpi-card accent">
            <span><Activity size={12} /> PUBLIC ORIGIN</span>
            <strong className="kpi-status">{session.publicBaseUrl || "未配置 PUBLIC_BASE_URL"}</strong>
          </div>
        </section>

        {/* Bots Section */}
        <section className="section-card">
          <div className="section-card-head">
            <div>
              <p className="section-kicker"><Bot size={12} /> AGENTS / PLATFORMS</p>
              <h2>Bots（聊天平台入口）</h2>
              <p>接入 QQ Official、Telegram 等多平台机器人，统一验签并路由到可见 Workers。</p>
            </div>
            <Button size="sm" onClick={openNewBotModal}>
              <Plus size={13} />
              新增 Bot
            </Button>
          </div>
          <div className="section-card-body">
            {botNotice ? (
              <div className={`inline-banner${botNotice.ok ? "" : " error"}`}>
                <span>{botNotice.text}</span>
              </div>
            ) : null}
            {bots.length === 0 ? (
              <div className="empty-state">
                <strong>尚未注册任何 Bot</strong>
                <span>点击右上角「新增 Bot」接入 QQ 或 Telegram 机器人。</span>
              </div>
            ) : (
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Bot ID</th>
                      <th>平台 / 标识</th>
                      <th>Webhook 回调地址</th>
                      <th>状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bots.map((bot) => {
                      const hookUrl = webhookUrlFor(bot);
                      return (
                        <tr key={bot.id}>
                          <td data-label="Bot ID">
                            <div><strong>{bot.id}</strong></div>
                            {bot.label ? <div className="cell-text" style={{ color: "var(--muted)", fontSize: 11 }}>{bot.label}</div> : null}
                          </td>
                          <td data-label="平台">
                            <div className="tag-list">
                              <span className="tag-chip accent">{bot.platform.toUpperCase()}</span>
                              {bot.meta.appId ? <span className="tag-chip">AppID: {bot.meta.appId}</span> : null}
                              {bot.meta.botUsername ? <span className="tag-chip">@{bot.meta.botUsername}</span> : null}
                            </div>
                          </td>
                          <td data-label="Webhook" className="cell-url">
                            <span className="mono-chip">
                              {hookUrl}
                              <button
                                type="button"
                                style={{ border: 0, background: "transparent", cursor: "pointer", padding: 0, display: "inline-flex" }}
                                title="复制 Webhook 地址"
                                onClick={() => void copyText(`hook:${bot.id}`, hookUrl)}
                              >
                                {copiedKey === `hook:${bot.id}` ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </span>
                          </td>
                          <td data-label="状态">
                            <span className={`status-pill ${bot.enabled ? "on" : "off"}`}>
                              {bot.enabled ? "ENABLED" : "DISABLED"}
                            </span>
                          </td>
                          <td data-label="操作">
                            <div className="row-actions">
                              <Button variant="secondary" size="sm" onClick={() => void openRoutePreview(bot)}>
                                <Sparkles size={12} />
                                指令表
                              </Button>
                              {bot.platform === "telegram" ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={busyKey === `sync:${bot.id}`}
                                  onClick={() => void handleSyncBot(bot)}
                                >
                                  {busyKey === `sync:${bot.id}` ? <Loader2 size={12} className="spin" /> : <Send size={12} />}
                                  同步 TG
                                </Button>
                              ) : null}
                              <Button variant="secondary" size="sm" onClick={() => openEditBotModal(bot)}>
                                <Pencil size={12} />
                                编辑
                              </Button>
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() => setConfirmState({
                                  title: `删除 Bot「${bot.id}」？`,
                                  description: "删除后该 Bot 及其所有可见性规则都会被移除，无法撤销。",
                                  actionLabel: "确认删除",
                                  onConfirm: async () => {
                                    await apiFetch(`/admin/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
                                    await loadDashboard();
                                  },
                                })}
                              >
                                <Trash2 size={12} />
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        {/* Workers Section */}
        <section className="section-card">
          <div className="section-card-head">
            <div>
              <p className="section-kicker"><Server size={12} /> PROVIDERS / UPSTREAMS</p>
              <h2>Workers（后端子站 / 能力提供方）</h2>
              <p>支持接收事件的交互式 Worker，以及不填 Endpoint 的纯主动推送型服务。</p>
            </div>
            <Button size="sm" onClick={openNewWorkerModal}>
              <Plus size={13} />
              新增 Worker
            </Button>
          </div>
          <div className="section-card-body">
            {workerNotice ? (
              <div className={`inline-banner${workerNotice.ok ? "" : " error"}`}>
                <span>{workerNotice.text}</span>
              </div>
            ) : null}
            {workers.length === 0 ? (
              <div className="empty-state">
                <strong>尚未注册任何 Worker</strong>
                <span>注册子站后，通过下方可见性矩阵即可将其开放给任意 Bot。</span>
              </div>
            ) : (
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Worker</th>
                      <th>入站 Endpoint & Manifest</th>
                      <th>状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {workers.map((worker) => (
                      <tr key={worker.id}>
                        <td data-label="Worker">
                          <div><strong>{worker.name}</strong> <span className="tag-chip">{worker.id}</span></div>
                          {worker.description ? <div style={{ color: "var(--muted)", fontSize: 11, marginTop: 4 }}>{worker.description}</div> : null}
                        </td>
                        <td data-label="Endpoint & Manifest" className="cell-url">
                          <div>{worker.endpointUrl ? <span className="mono-chip">{worker.endpointUrl}</span> : <span className="tag-chip">仅出站推送</span>}</div>
                          {worker.manifest?.commands.length ? (
                            <div className="tag-list" style={{ marginTop: 6 }}>
                              {worker.manifest.namespace ? <span className="tag-chip accent">/{worker.manifest.namespace}</span> : null}
                              {worker.manifest.commands.map((cmd) => (
                                <span key={cmd.name} className="tag-chip">/{cmd.name}</span>
                              ))}
                            </div>
                          ) : null}
                          {pingResults[worker.id] ? (
                            <div className={`test-result-note${pingResults[worker.id].ok ? "" : " error"}`}>
                              {pingResults[worker.id].text}
                            </div>
                          ) : null}
                        </td>
                        <td data-label="状态">
                          <span className={`status-pill ${worker.enabled ? "on" : "off"}`}>
                            {worker.enabled ? "ENABLED" : "DISABLED"}
                          </span>
                        </td>
                        <td data-label="操作">
                          <div className="row-actions">
                            {worker.endpointUrl ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={busyKey === `ping:${worker.id}`}
                                onClick={() => void handlePingWorker(worker)}
                              >
                                {busyKey === `ping:${worker.id}` ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
                                探测 / 同步
                              </Button>
                            ) : null}
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busyKey === `rotate:${worker.id}`}
                              onClick={() => void handleRotateToken(worker)}
                            >
                              <KeyRound size={12} />
                              轮换 Token
                            </Button>
                            <Button variant="secondary" size="sm" onClick={() => openEditWorkerModal(worker)}>
                              <Pencil size={12} />
                              编辑
                            </Button>
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => setConfirmState({
                                title: `删除 Worker「${worker.id}」？`,
                                description: "删除后关联的可见性规则与 API Token 会立即失效。",
                                actionLabel: "确认删除",
                                onConfirm: async () => {
                                  await apiFetch(`/admin/workers/${encodeURIComponent(worker.id)}`, { method: "DELETE" });
                                  await loadDashboard();
                                },
                              })}
                            >
                              <Trash2 size={12} />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        {/* Grants Section */}
        <section className="section-card">
          <div className="section-card-head">
            <div>
              <p className="section-kicker"><Link2 size={12} /> VISIBILITY & ROUTING MATRIX</p>
              <h2>Bot ↔ Worker 可见性策略</h2>
              <p>控制哪些 Bot 能调用哪些 Worker 的指令，以及 Worker 能通过哪些 Bot 主动推送消息。</p>
            </div>
            <Button size="sm" onClick={() => openGrantModal()} disabled={bots.length === 0 || workers.length === 0}>
              <Plus size={13} />
              配置授权
            </Button>
          </div>
          <div className="section-card-body">
            {grantNotice ? (
              <div className={`inline-banner${grantNotice.ok ? "" : " error"}`}>
                <span>{grantNotice.text}</span>
              </div>
            ) : null}
            {grants.length === 0 ? (
              <div className="empty-state">
                <strong>尚未配置任何 Bot ↔ Worker 关系</strong>
                <span>未授权的 Worker 对 Bot 默认不可见，点击「配置授权」按需开放。</span>
              </div>
            ) : (
              <div className="data-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Bot → Worker</th>
                      <th>入站路由</th>
                      <th>主动推送</th>
                      <th>优先级 / 状态</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {grants.map((grant) => (
                      <tr key={`${grant.botId}:${grant.workerId}`}>
                        <td data-label="映射">
                          <span className="mono-chip">{grant.botId} ↔ {grant.workerId}</span>
                        </td>
                        <td data-label="入站路由">
                          <div className="tag-list">
                            <span className="tag-chip accent">{MODE_LABELS[grant.inboundMode]}</span>
                            {grant.commandPrefix ? <span className="tag-chip">前缀 {grant.commandPrefix}</span> : null}
                            {grant.exposeAliases ? <span className="tag-chip">暴露别名</span> : <span className="tag-chip">仅前缀</span>}
                            {grant.allowedScenes.map((s) => <span key={s} className="tag-chip">{s}</span>)}
                          </div>
                        </td>
                        <td data-label="主动推送">
                          {grant.allowProactive ? (
                            <div className="tag-list">
                              <span className="tag-chip accent">允许</span>
                              {grant.proactiveScenes.map((s) => <span key={s} className="tag-chip">{s}</span>)}
                            </div>
                          ) : <span style={{ color: "var(--muted)" }}>禁止</span>}
                        </td>
                        <td data-label="优先级">
                          <div className="tag-list">
                            <span className="tag-chip">P{grant.priority}</span>
                            <span className={`status-pill ${grant.enabled ? "on" : "off"}`}>{grant.enabled ? "ON" : "OFF"}</span>
                          </div>
                        </td>
                        <td data-label="操作">
                          <div className="row-actions">
                            <Button variant="secondary" size="sm" onClick={() => openGrantModal(grant)}>
                              <Pencil size={12} />
                              编辑
                            </Button>
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => setConfirmState({
                                title: `移除 ${grant.botId} ↔ ${grant.workerId}？`,
                                description: "移除后该 Bot 将不再可见此 Worker，且 Worker 无法再通过该 Bot 推送消息。",
                                actionLabel: "确认移除",
                                onConfirm: async () => {
                                  await apiFetch(`/admin/grants/${encodeURIComponent(grant.botId)}/${encodeURIComponent(grant.workerId)}`, { method: "DELETE" });
                                  await loadDashboard();
                                },
                              })}
                            >
                              <Trash2 size={12} />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </main>

      <footer className="footer">
        <span>BOT GATEWAY · PROTOCOL V1</span>
        <span>AUTH: {session.authMode === "access" ? "CLOUDFLARE ACCESS" : "ADMIN_SECRET"}</span>
      </footer>

      {/* Bot Dialog */}
      <Dialog open={botModalOpen} onOpenChange={setBotModalOpen}>
        <DialogContent>
          <DialogTitle>{editingBot ? `编辑 Bot「${editingBot.id}」` : "新增 Bot"}</DialogTitle>
          <DialogDescription>平台凭据会使用 MASTER_KEY 加密存库；编辑时留空密钥字段代表保持原值不变。</DialogDescription>
          <form className="dialog-form" onSubmit={handleSaveBot}>
            {!editingBot ? (
              <>
                <label className="form-field">
                  <span>BOT ID</span>
                  <input required placeholder="如 qq-main / tg-main" value={botId} onChange={(e) => setBotId(e.target.value)} />
                </label>
                <label className="form-field">
                  <span>PLATFORM</span>
                  <select value={botPlatform} onChange={(e) => setBotPlatform(e.target.value as Platform)}>
                    <option value="qq">QQ Official Bot</option>
                    <option value="telegram">Telegram Bot</option>
                  </select>
                </label>
              </>
            ) : null}
            <label className="form-field">
              <span>显示名称（可选）</span>
              <input placeholder="如 主力 QQ 机器人" value={botLabel} onChange={(e) => setBotLabel(e.target.value)} />
            </label>
            {botPlatform === "qq" ? (
              <>
                <label className="form-field">
                  <span>QQ APP ID</span>
                  <input required={!editingBot} value={qqAppId} onChange={(e) => setQqAppId(e.target.value)} />
                </label>
                <label className="form-field">
                  <span>QQ CLIENT SECRET</span>
                  <input type="password" required={!editingBot} placeholder={editingBot ? "留空保持不变" : ""} value={qqSecret} onChange={(e) => setQqSecret(e.target.value)} />
                </label>
              </>
            ) : (
              <>
                <label className="form-field">
                  <span>TELEGRAM BOT TOKEN</span>
                  <input type="password" required={!editingBot} placeholder={editingBot ? "留空保持不变" : "123456:ABC-DEF..."} value={tgToken} onChange={(e) => setTgToken(e.target.value)} />
                </label>
                <label className="form-field">
                  <span>WEBHOOK SECRET TOKEN</span>
                  <input type="password" required={!editingBot} placeholder={editingBot ? "留空保持不变" : "8-256 位随机字符串"} value={tgSecret} onChange={(e) => setTgSecret(e.target.value)} />
                </label>
                <label className="form-field">
                  <span>BOT USERNAME（可选，群聊去 @ 后缀）</span>
                  <input placeholder="my_bot" value={tgUsername} onChange={(e) => setTgUsername(e.target.value)} />
                </label>
              </>
            )}
            <div className="check-row">
              <label><input type="checkbox" checked={botEnabled} onChange={(e) => setBotEnabled(e.target.checked)} /> 启用该 Bot</label>
            </div>
            {botModalError ? <p className="login-error">{botModalError}</p> : null}
            <div className="dialog-actions">
              <Button type="button" variant="secondary" onClick={() => setBotModalOpen(false)}>取消</Button>
              <Button type="submit" disabled={botSaving}>{botSaving ? "保存中…" : "保存"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Worker Dialog */}
      <Dialog open={workerModalOpen} onOpenChange={setWorkerModalOpen}>
        <DialogContent>
          <DialogTitle>{editingWorker ? `编辑 Worker「${editingWorker.id}」` : "新增 Worker"}</DialogTitle>
          <DialogDescription>创建后将生成独立 API Token（供 Worker 调网关出站）与 HMAC Signing Secret（供 Worker 验收入站事件）。</DialogDescription>
          <form className="dialog-form" onSubmit={handleSaveWorker}>
            {!editingWorker ? (
              <label className="form-field">
                <span>WORKER ID</span>
                <input required placeholder="如 arconline / blog / ops" value={workerId} onChange={(e) => setWorkerId(e.target.value)} />
              </label>
            ) : null}
            <label className="form-field">
              <span>显示名称</span>
              <input required placeholder="如 ArcOnline" value={workerName} onChange={(e) => setWorkerName(e.target.value)} />
            </label>
            <label className="form-field">
              <span>简介（显示在 /help 中）</span>
              <input placeholder="如 Arcaea B50 成绩同步与查询" value={workerDesc} onChange={(e) => setWorkerDesc(e.target.value)} />
            </label>
            <label className="form-field">
              <span>INBOUND ENDPOINT URL（纯推送服务可留空）</span>
              <input placeholder="https://worker.example.com/api/bot/gateway" value={workerUrl} onChange={(e) => setWorkerUrl(e.target.value)} />
            </label>
            <label className="form-field">
              <span>SIGNING SECRET（新增留空自动生成，编辑留空保持不变）</span>
              <input type="password" value={workerSignSecret} onChange={(e) => setWorkerSignSecret(e.target.value)} />
            </label>
            <div className="check-row">
              <label><input type="checkbox" checked={workerEnabled} onChange={(e) => setWorkerEnabled(e.target.checked)} /> 启用该 Worker</label>
            </div>
            {workerModalError ? <p className="login-error">{workerModalError}</p> : null}
            <div className="dialog-actions">
              <Button type="button" variant="secondary" onClick={() => setWorkerModalOpen(false)}>取消</Button>
              <Button type="submit" disabled={workerSaving}>{workerSaving ? "保存中…" : "保存"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Grant Dialog */}
      <Dialog open={grantModalOpen} onOpenChange={setGrantModalOpen}>
        <DialogContent>
          <DialogTitle>配置 Bot ↔ Worker 可见性</DialogTitle>
          <DialogDescription>决定该 Bot 能否路由指令到此 Worker，以及 Worker 能否借此 Bot 主动发消息。</DialogDescription>
          <form className="dialog-form" onSubmit={handleSaveGrant}>
            <label className="form-field">
              <span>BOT</span>
              <select value={grantBotId} onChange={(e) => setGrantBotId(e.target.value)}>
                {bots.map((b) => <option key={b.id} value={b.id}>{b.id} ({b.platform})</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>WORKER</span>
              <select value={grantWorkerId} onChange={(e) => setGrantWorkerId(e.target.value)}>
                {workers.map((w) => <option key={w.id} value={w.id}>{w.name} ({w.id})</option>)}
              </select>
            </label>
            <label className="form-field">
              <span>入站模式</span>
              <select value={grantMode} onChange={(e) => setGrantMode(e.target.value as InboundMode)}>
                <option value="commands">指令路由（推荐，按前缀/别名分发）</option>
                <option value="default">默认兜底（未命中指令的消息都转给它）</option>
                <option value="exclusive">独占路由（该 Bot 专属）</option>
                <option value="disabled">仅出站（不接收用户指令）</option>
              </select>
            </label>
            <label className="form-field">
              <span>命令前缀覆盖（可选，如 /arc；留空则沿用 Worker Manifest namespace）</span>
              <input placeholder="/arc" value={grantPrefix} onChange={(e) => setGrantPrefix(e.target.value)} />
            </label>
            <label className="form-field">
              <span>优先级（数值越小越优先，默认 100）</span>
              <input type="number" min={0} max={10000} value={grantPriority} onChange={(e) => setGrantPriority(e.target.value)} />
            </label>
            <div className="check-row">
              <label><input type="checkbox" checked={grantEnabled} onChange={(e) => setGrantEnabled(e.target.checked)} /> 启用规则</label>
              <label><input type="checkbox" checked={grantExposeAliases} onChange={(e) => setGrantExposeAliases(e.target.checked)} /> 暴露顶层命令别名（如 /b50）</label>
            </div>
            <div className="form-field">
              <span>入站允许场景</span>
              <div className="check-row">
                <label><input type="checkbox" checked={grantAllowC2C} onChange={(e) => setGrantAllowC2C(e.target.checked)} /> 私聊 (c2c)</label>
                <label><input type="checkbox" checked={grantAllowGroup} onChange={(e) => setGrantAllowGroup(e.target.checked)} /> 群聊 (group)</label>
              </div>
            </div>
            <div className="form-field">
              <span>主动推送权限</span>
              <div className="check-row">
                <label><input type="checkbox" checked={grantProactive} onChange={(e) => setGrantProactive(e.target.checked)} /> 允许此 Worker 通过该 Bot 主动推消息</label>
              </div>
              {grantProactive ? (
                <div className="check-row">
                  <label><input type="checkbox" checked={grantProactiveC2C} onChange={(e) => setGrantProactiveC2C(e.target.checked)} /> 私聊推送</label>
                  <label><input type="checkbox" checked={grantProactiveGroup} onChange={(e) => setGrantProactiveGroup(e.target.checked)} /> 群聊推送</label>
                </div>
              ) : null}
            </div>
            {grantModalError ? <p className="login-error">{grantModalError}</p> : null}
            <div className="dialog-actions">
              <Button type="button" variant="secondary" onClick={() => setGrantModalOpen(false)}>取消</Button>
              <Button type="submit" disabled={grantSaving}>{grantSaving ? "保存中…" : "保存"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* One-time secret reveal dialog */}
      <Dialog open={Boolean(revealedSecret)} onOpenChange={(open) => { if (!open) setRevealedSecret(null); }}>
        <DialogContent>
          <DialogTitle>{revealedSecret?.title}</DialogTitle>
          <DialogDescription>请立即保存到目标 Worker 的环境变量中，关闭此窗口后网关不会再展示明文。</DialogDescription>
          {revealedSecret ? (
            <div>
              <div className="secret-box">
                <strong style={{ fontSize: 11 }}>BOT_GATEWAY_API_TOKEN (Worker → Gateway Bearer)</strong>
                <code>{revealedSecret.apiToken}</code>
                <div>
                  <Button size="sm" variant="secondary" onClick={() => void copyText("rev-api", revealedSecret.apiToken)}>
                    {copiedKey === "rev-api" ? <Check size={12} /> : <Copy size={12} />}
                    复制 API Token
                  </Button>
                </div>
              </div>
              {revealedSecret.signingSecret ? (
                <div className="secret-box">
                  <strong style={{ fontSize: 11 }}>BOT_GATEWAY_SIGNING_SECRET (Gateway → Worker HMAC)</strong>
                  <code>{revealedSecret.signingSecret}</code>
                  <div>
                    <Button size="sm" variant="secondary" onClick={() => void copyText("rev-sign", revealedSecret.signingSecret!)}>
                      {copiedKey === "rev-sign" ? <Check size={12} /> : <Copy size={12} />}
                      复制 Signing Secret
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="dialog-actions" style={{ marginTop: 16 }}>
                <Button onClick={() => setRevealedSecret(null)}>我已保存</Button>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Bot route preview dialog */}
      <Dialog open={Boolean(routePreviewBot)} onOpenChange={(open) => { if (!open) setRoutePreviewBot(null); }}>
        <DialogContent>
          <DialogTitle>Bot「{routePreviewBot?.id}」生效指令表</DialogTitle>
          <DialogDescription>以下指令由当前已启用的可见性规则与 Worker Manifest 动态汇总生成。</DialogDescription>
          {!routePreview ? (
            <div style={{ padding: 20, textAlign: "center" }}><Loader2 className="spin" size={20} /></div>
          ) : (
            <div style={{ display: "grid", gap: 10, marginTop: 14 }}>
              {routePreview.routes.length === 0 ? (
                <p style={{ color: "var(--muted)", fontSize: 12 }}>当前未暴露任何显式指令（请先配置授权并探测 Worker Manifest）。</p>
              ) : (
                routePreview.routes.map((r) => (
                  <div key={`${r.trigger}:${r.workerId}`} className="secret-box" style={{ marginTop: 0 }}>
                    <div className="tag-list">
                      <span className="mono-chip">{r.trigger}</span>
                      <span className="tag-chip accent">{r.workerName}</span>
                      {r.scenes.map((s) => <span key={s} className="tag-chip">{s}</span>)}
                    </div>
                    <span style={{ fontSize: 11, color: "var(--muted)" }}>{r.description}</span>
                  </div>
                ))
              )}
              {routePreview.defaultWorkerId ? (
                <p style={{ fontSize: 12, margin: 0 }}>默认兜底 Worker：<strong>{routePreview.defaultWorkerId}</strong></p>
              ) : null}
              {routePreview.conflicts.length > 0 ? (
                <div className="inline-banner error" style={{ marginBottom: 0 }}>
                  <div>
                    <strong>检测到 {routePreview.conflicts.length} 处指令冲突（按优先级仲裁）：</strong>
                    {routePreview.conflicts.map((c, idx) => (
                      <div key={idx}>{c.trigger} → 由 {c.winnerWorkerId} 胜出（遮蔽 {c.shadowedWorkerId}）</div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Confirm dialog */}
      <Dialog open={Boolean(confirmState)} onOpenChange={(open) => { if (!open && !confirmPending) setConfirmState(null); }}>
        <DialogContent>
          <DialogTitle>{confirmState?.title}</DialogTitle>
          <DialogDescription>{confirmState?.description}</DialogDescription>
          <div className="dialog-actions" style={{ marginTop: 18 }}>
            <Button variant="secondary" disabled={confirmPending} onClick={() => setConfirmState(null)}>取消</Button>
            <Button
              variant="danger"
              disabled={confirmPending}
              onClick={async () => {
                if (!confirmState) return;
                setConfirmPending(true);
                try {
                  await confirmState.onConfirm();
                  setConfirmState(null);
                } finally {
                  setConfirmPending(false);
                }
              }}
            >
              {confirmPending ? "处理中…" : confirmState?.actionLabel}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

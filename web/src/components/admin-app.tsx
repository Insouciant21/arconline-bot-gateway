import "@m3e/web/theme";
import "@m3e/web/snackbar";
import "@/lib/icons";

import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCallout } from "@m3e/react/callout";
import { M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eDropdown } from "@m3e/react/dropdown";
import { M3eIcon } from "@m3e/react/icon";
import { M3eNumberField } from "@m3e/react/number-field";
import { M3eOption } from "@m3e/react/option";
import { M3eSecret, M3eSecretToggle } from "@m3e/react/secret";
import { M3eSwitch } from "@m3e/react/switch";
import { M3eTextField } from "@m3e/react/text-field";
import { AppShell, type NavTab } from "@/components/app-shell";
import { LoginView, SessionLoadingView } from "@/components/auth-view";
import { BotsView } from "@/components/bots-view";
import { GrantsView } from "@/components/grants-view";
import { OverviewView } from "@/components/overview-view";
import { WorkersView } from "@/components/workers-view";
import {
  apiFetch,
  copyToClipboard,
  MODE_DESCRIPTIONS,
  MODE_ICONS,
  MODE_LABELS,
  notify,
  type BotItem,
  type GrantItem,
  type InboundMode,
  type PingResult,
  type Platform,
  type RoutingPreview,
  type Scene,
  type SessionInfo,
  type WorkerItem,
} from "@/lib/api";
import { applyThemeToRoot, loadThemeSettings, type ThemeSettings } from "@/lib/theme";
import { broadcastAdminLogout, startAdminEventStream, type LiveSyncStatus } from "@/lib/live-sync";

interface RevealedSecretPayload {
  title: string;
  workerId: string;
  apiToken: string;
  signingSecret?: string;
}

const ALL_MODES: readonly InboundMode[] = ["commands", "default", "exclusive", "disabled"];

function parseHashTab(): NavTab {
  const raw = window.location.hash.replace(/^#\/?/, "").toLowerCase();
  if (raw === "bots" || raw === "workers" || raw === "grants" || raw === "overview") return raw;
  return "overview";
}

export function AdminApp() {
  const [theme, setTheme] = React.useState<ThemeSettings>(() => loadThemeSettings());
  const [activeTab, setActiveTab] = React.useState<NavTab>(() => parseHashTab());

  const botFormRef = React.useRef<HTMLFormElement | null>(null);
  const workerFormRef = React.useRef<HTMLFormElement | null>(null);
  const grantFormRef = React.useRef<HTMLFormElement | null>(null);

  const [checkingSession, setCheckingSession] = React.useState(true);
  const [redirectingToLogin, setRedirectingToLogin] = React.useState(false);
  const [session, setSession] = React.useState<SessionInfo | null>(null);
  const [bots, setBots] = React.useState<BotItem[]>([]);
  const [workers, setWorkers] = React.useState<WorkerItem[]>([]);
  const [grants, setGrants] = React.useState<GrantItem[]>([]);
  const [liveSyncStatus, setLiveSyncStatus] = React.useState<LiveSyncStatus>("connecting");

  const sseStampRef = React.useRef(0);
  const sessionRef = React.useRef<SessionInfo | null>(null);
  const routePreviewBotRef = React.useRef<BotItem | null>(null);
  const routePreviewReqRef = React.useRef(0);

  const [loginSecret, setLoginSecret] = React.useState("");
  const [loginError, setLoginError] = React.useState("");
  const [loginPending, setLoginPending] = React.useState(false);

  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [pingResults, setPingResults] = React.useState<Record<string, PingResult>>({});

  // Bot modal
  const [botModalOpen, setBotModalOpen] = React.useState(false);
  const [botFormSession, setBotFormSession] = React.useState(0);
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

  // Bot route preview
  const [routePreviewBot, setRoutePreviewBot] = React.useState<BotItem | null>(null);
  const [routePreview, setRoutePreview] = React.useState<RoutingPreview | null>(null);

  // Worker modal
  const [workerModalOpen, setWorkerModalOpen] = React.useState(false);
  const [workerFormSession, setWorkerFormSession] = React.useState(0);
  const [editingWorker, setEditingWorker] = React.useState<WorkerItem | null>(null);
  const [workerId, setWorkerId] = React.useState("");
  const [workerName, setWorkerName] = React.useState("");
  const [workerDesc, setWorkerDesc] = React.useState("");
  const [workerUrl, setWorkerUrl] = React.useState("");
  const [workerSignSecret, setWorkerSignSecret] = React.useState("");
  const [workerEnabled, setWorkerEnabled] = React.useState(true);
  const [workerSaving, setWorkerSaving] = React.useState(false);
  const [workerModalError, setWorkerModalError] = React.useState("");
  const [revealedSecret, setRevealedSecret] = React.useState<RevealedSecretPayload | null>(null);
  const [secretRevealSession, setSecretRevealSession] = React.useState(0);
  const [apiSecretRevealed, setApiSecretRevealed] = React.useState(true);
  const [signSecretRevealed, setSignSecretRevealed] = React.useState(true);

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
  const [grantPriority, setGrantPriority] = React.useState<number | null>(100);
  const [grantEnabled, setGrantEnabled] = React.useState(true);
  const [grantSaving, setGrantSaving] = React.useState(false);
  const [grantModalError, setGrantModalError] = React.useState("");

  // Confirm delete dialog
  const [confirmState, setConfirmState] = React.useState<{
    title: string;
    description: string;
    actionLabel: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [confirmPending, setConfirmPending] = React.useState(false);

  React.useEffect(() => {
    applyThemeToRoot(theme);
  }, [theme]);

  React.useEffect(() => {
    const onHash = () => setActiveTab(parseHashTab());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const selectTab = React.useCallback((tab: NavTab) => {
    setActiveTab(tab);
    if (window.location.hash !== `#${tab}`) {
      window.history.replaceState(null, "", `#${tab}`);
    }
  }, []);

  React.useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  React.useEffect(() => {
    routePreviewBotRef.current = routePreviewBot;
  }, [routePreviewBot]);

  const loadDashboard = React.useCallback(async () => {
    const stampBefore = sseStampRef.current;
    try {
      const sess = await apiFetch<SessionInfo>("/admin/session");
      const [botsRes, workersRes, grantsRes] = await Promise.all([
        apiFetch<{ bots: BotItem[] }>("/admin/bots"),
        apiFetch<{ workers: WorkerItem[] }>("/admin/workers"),
        apiFetch<{ grants: GrantItem[] }>("/admin/grants"),
      ]);
      setSession(sess);
      if (sseStampRef.current === stampBefore) {
        setBots(botsRes.bots);
        setWorkers(workersRes.workers);
        setGrants(grantsRes.grants);
      }
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 401) {
        if (error instanceof Error && error.message === "正在跳转 Cloudflare Access 登录…") {
          setRedirectingToLogin(true);
        } else {
          setSession(null);
        }
      } else {
        notify(error instanceof Error ? error.message : "加载数据失败", 4500);
      }
    } finally {
      setCheckingSession(false);
    }
  }, []);

  React.useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const authenticated = Boolean(session?.authenticated);

  React.useEffect(() => {
    if (!authenticated) {
      setLiveSyncStatus("connecting");
      return;
    }
    return startAdminEventStream({
      onStatusChange: setLiveSyncStatus,
      onSnapshot: (snapshot) => {
        sseStampRef.current += 1;
        setBots(snapshot.bots);
        setWorkers(snapshot.workers);
        setGrants(snapshot.grants);

        const openPreview = routePreviewBotRef.current;
        if (openPreview) {
          const matchedBot = snapshot.bots.find((b) => b.id === openPreview.id);
          if (!matchedBot) {
            setRoutePreviewBot(null);
            setRoutePreview(null);
          } else {
            setRoutePreviewBot(matchedBot);
            const reqId = ++routePreviewReqRef.current;
            void apiFetch<RoutingPreview>(`/admin/bots/${encodeURIComponent(matchedBot.id)}/routes`)
              .then((data) => {
                if (routePreviewReqRef.current === reqId && routePreviewBotRef.current?.id === matchedBot.id) {
                  setRoutePreview(data);
                }
              })
              .catch(() => {
                // Keep existing preview if transient fetch fails.
              });
          }
        }
      },
      onUnauthorized: (loginUrl) => {
        if (loginUrl) {
          if (loginUrl !== window.location.href) window.location.assign(loginUrl);
          setRedirectingToLogin(true);
          return;
        }
        if (sessionRef.current?.authMode === "access") {
          setRedirectingToLogin(true);
          window.location.reload();
          return;
        }
        setSession(null);
      },
      onAccessForbidden: () => {
        window.location.reload();
      },
    });
  }, [authenticated]);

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
      notify("登录成功");
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : "登录失败");
    } finally {
      setLoginPending(false);
    }
  }

  async function handleLogout() {
    try {
      const res = await apiFetch<{ ok: boolean; redirectTo?: string }>("/admin/logout", {
        method: "POST",
      });
      broadcastAdminLogout();
      if (res.redirectTo) {
        window.location.assign(res.redirectTo);
        return;
      }
    } catch {
      // Fall through to clearing local session state.
    }
    setSession(null);
    notify("已退出当前管理会话");
  }

  // --- Bot handlers ---

  function openNewBotModal() {
    setBotFormSession((n) => n + 1);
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
    setBotFormSession((n) => n + 1);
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
      const credentials =
        botPlatform === "qq"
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
        notify(`已更新 Bot「${editingBot.id}」`);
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
        notify(`已注册 ${botPlatform.toUpperCase()} Bot「${botId.trim()}」`);
      }
      setBotModalOpen(false);
      await loadDashboard();
    } catch (error) {
      setBotModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setBotSaving(false);
    }
  }

  async function handleToggleBot(bot: BotItem, enabled: boolean) {
    const stampBefore = sseStampRef.current;
    setBusyKey(`toggle-bot:${bot.id}`);
    try {
      await apiFetch(`/admin/bots/${encodeURIComponent(bot.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      if (sseStampRef.current === stampBefore) {
        setBots((prev) => prev.map((b) => (b.id === bot.id ? { ...b, enabled } : b)));
      }
      notify(`已${enabled ? "启用" : "停用"} Bot「${bot.id}」`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "更新状态失败", 4000);
      await loadDashboard();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSyncBot(bot: BotItem) {
    setBusyKey(`sync:${bot.id}`);
    try {
      const res = await apiFetch<{
        ok: boolean;
        webhookSynced?: boolean;
        commandsSynced?: number;
        detail?: string;
      }>(`/admin/bots/${encodeURIComponent(bot.id)}/sync`, { method: "POST" });
      notify(
        res.detail ||
          `已同步「${bot.id}」：Webhook ${res.webhookSynced ? "已注册" : "已跳过"}，指令菜单 ${res.commandsSynced ?? 0} 条`,
        4200,
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : "同步失败", 4500);
    } finally {
      setBusyKey(null);
    }
  }

  async function openRoutePreview(bot: BotItem) {
    const reqId = ++routePreviewReqRef.current;
    setRoutePreviewBot(bot);
    setRoutePreview(null);
    try {
      const data = await apiFetch<RoutingPreview>(`/admin/bots/${encodeURIComponent(bot.id)}/routes`);
      if (routePreviewReqRef.current === reqId) {
        setRoutePreview(data);
      }
    } catch (error) {
      if (routePreviewReqRef.current === reqId) {
        notify(error instanceof Error ? error.message : "加载指令表失败", 4000);
        setRoutePreviewBot(null);
      }
    }
  }

  // --- Worker handlers ---

  function showRevealedSecret(payload: RevealedSecretPayload) {
    setSecretRevealSession((n) => n + 1);
    setApiSecretRevealed(true);
    setSignSecretRevealed(true);
    setRevealedSecret(payload);
  }

  function openNewWorkerModal() {
    setWorkerFormSession((n) => n + 1);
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
    setWorkerFormSession((n) => n + 1);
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
        notify(`已更新 Worker「${editingWorker.id}」`);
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
        showRevealedSecret({
          title: `Worker「${res.worker.id}」凭据`,
          workerId: res.worker.id,
          apiToken: res.credentials.apiToken,
          signingSecret: res.credentials.signingSecret,
        });
        notify(`已注册 Worker「${res.worker.id}」`);
      }
      setWorkerModalOpen(false);
      await loadDashboard();
    } catch (error) {
      setWorkerModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setWorkerSaving(false);
    }
  }

  async function handleToggleWorker(worker: WorkerItem, enabled: boolean) {
    const stampBefore = sseStampRef.current;
    setBusyKey(`toggle-worker:${worker.id}`);
    try {
      await apiFetch(`/admin/workers/${encodeURIComponent(worker.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      if (sseStampRef.current === stampBefore) {
        setWorkers((prev) => prev.map((w) => (w.id === worker.id ? { ...w, enabled } : w)));
      }
      notify(`已${enabled ? "启用" : "停用"} Worker「${worker.name}」`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "更新状态失败", 4000);
      await loadDashboard();
    } finally {
      setBusyKey(null);
    }
  }

  async function handlePingWorker(worker: WorkerItem) {
    setBusyKey(`ping:${worker.id}`);
    try {
      const res = await apiFetch<{ ok: boolean; latencyMs?: number; message: string }>(
        `/admin/workers/${encodeURIComponent(worker.id)}/ping`,
        { method: "POST" },
      );
      setPingResults((prev) => ({
        ...prev,
        [worker.id]: { ok: res.ok, text: res.message, latencyMs: res.latencyMs },
      }));
      notify(`${worker.name}：${res.message}`, 3600);
      if (res.ok) await loadDashboard();
    } catch (error) {
      const msg = error instanceof Error ? error.message : "探测失败";
      setPingResults((prev) => ({ ...prev, [worker.id]: { ok: false, text: msg } }));
      notify(`${worker.name}：${msg}`, 4200);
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
      showRevealedSecret({
        title: `Worker「${worker.id}」新 API Token`,
        workerId: worker.id,
        apiToken: res.apiToken,
      });
      notify(`已轮换「${worker.id}」API Token`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "轮换失败", 4200);
    } finally {
      setBusyKey(null);
    }
  }

  // --- Grant handlers ---

  function applyGrantDraft(targetBotId: string, targetWorkerId: string, explicitExisting?: GrantItem) {
    const matched =
      explicitExisting ??
      grants.find((g) => g.botId === targetBotId && g.workerId === targetWorkerId);

    setGrantBotId(targetBotId);
    setGrantWorkerId(targetWorkerId);
    setGrantMode(matched?.inboundMode ?? "commands");
    setGrantPrefix(matched?.commandPrefix ?? "");
    setGrantExposeAliases(matched?.exposeAliases ?? true);
    setGrantAllowC2C(matched ? matched.allowedScenes.includes("c2c") : true);
    setGrantAllowGroup(matched ? matched.allowedScenes.includes("group") : false);
    setGrantProactive(matched?.allowProactive ?? false);
    setGrantProactiveC2C(matched ? matched.proactiveScenes.includes("c2c") : true);
    setGrantProactiveGroup(matched ? matched.proactiveScenes.includes("group") : false);
    setGrantPriority(matched?.priority ?? 100);
    setGrantEnabled(matched?.enabled ?? true);
    setGrantModalError("");
  }

  function openGrantModal(existing?: GrantItem, presetPair?: { botId?: string; workerId?: string }) {
    const resolvedBot = existing?.botId ?? presetPair?.botId ?? bots[0]?.id ?? "";
    const resolvedWorker = existing?.workerId ?? presetPair?.workerId ?? workers[0]?.id ?? "";
    applyGrantDraft(resolvedBot, resolvedWorker, existing);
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
    const resolvedPriority = grantPriority === null ? 100 : grantPriority;
    if (!Number.isSafeInteger(resolvedPriority) || resolvedPriority < 0 || resolvedPriority > 10000) {
      setGrantModalError("优先级必须是 0 到 10000 之间的整数");
      return;
    }

    setGrantSaving(true);
    try {
      await apiFetch(
        `/admin/grants/${encodeURIComponent(grantBotId)}/${encodeURIComponent(grantWorkerId)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            enabled: grantEnabled,
            inboundMode: grantMode,
            commandPrefix: grantPrefix.trim() || null,
            exposeAliases: grantExposeAliases,
            allowedScenes,
            allowProactive: grantProactive,
            proactiveScenes: grantProactive ? proactiveScenes : ["c2c"],
            priority: resolvedPriority,
          }),
        },
      );
      setGrantModalOpen(false);
      notify(`已保存可见性规则：${grantBotId} ↔ ${grantWorkerId}`);
      await loadDashboard();
    } catch (error) {
      setGrantModalError(error instanceof Error ? error.message : "保存失败");
    } finally {
      setGrantSaving(false);
    }
  }

  async function handleToggleGrant(grant: GrantItem, enabled: boolean) {
    const stampBefore = sseStampRef.current;
    const key = `${grant.botId}:${grant.workerId}`;
    setBusyKey(`toggle-grant:${key}`);
    try {
      await apiFetch(
        `/admin/grants/${encodeURIComponent(grant.botId)}/${encodeURIComponent(grant.workerId)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            enabled,
            inboundMode: grant.inboundMode,
            commandPrefix: grant.commandPrefix,
            exposeAliases: grant.exposeAliases,
            allowedScenes: grant.allowedScenes,
            allowProactive: grant.allowProactive,
            proactiveScenes: grant.proactiveScenes,
            priority: grant.priority,
          }),
        },
      );
      if (sseStampRef.current === stampBefore) {
        setGrants((prev) =>
          prev.map((g) => (g.botId === grant.botId && g.workerId === grant.workerId ? { ...g, enabled } : g)),
        );
      }
      notify(`已${enabled ? "启用" : "停用"}连线 ${grant.botId} ↔ ${grant.workerId}`);
    } catch (error) {
      notify(error instanceof Error ? error.message : "更新失败", 4000);
      await loadDashboard();
    } finally {
      setBusyKey(null);
    }
  }

  const envSnippetReal = React.useMemo(() => {
    if (!revealedSecret) return "";
    const lines = [`BOT_GATEWAY_API_TOKEN=${revealedSecret.apiToken}`];
    if (revealedSecret.signingSecret) {
      lines.push(`BOT_GATEWAY_SIGNING_SECRET=${revealedSecret.signingSecret}`);
    }
    return lines.join("\n");
  }, [revealedSecret]);

  const envSnippetDisplay = React.useMemo(() => {
    if (!revealedSecret) return "";
    const maskedApi = "gw_wrk_••••••••••••••••••••••••••••••••";
    const maskedSign = "gw_sec_••••••••••••••••••••••••••••••••";
    const lines = [
      `BOT_GATEWAY_API_TOKEN=${apiSecretRevealed ? revealedSecret.apiToken : maskedApi}`,
    ];
    if (revealedSecret.signingSecret) {
      lines.push(
        `BOT_GATEWAY_SIGNING_SECRET=${signSecretRevealed ? revealedSecret.signingSecret : maskedSign}`,
      );
    }
    return lines.join("\n");
  }, [revealedSecret, apiSecretRevealed, signSecretRevealed]);

  if (checkingSession || redirectingToLogin) {
    return <SessionLoadingView redirecting={redirectingToLogin} />;
  }

  if (!session?.authenticated) {
    return (
      <LoginView
        secret={loginSecret}
        error={loginError}
        pending={loginPending}
        theme={theme}
        onSecretChange={(val) => {
          setLoginSecret(val);
          if (loginError) setLoginError("");
        }}
        onSubmit={handleLogin}
        onChangeTheme={setTheme}
      />
    );
  }

  return (
    <>
      <AppShell
        activeTab={activeTab}
        onSelectTab={selectTab}
        botsCount={bots.length}
        workersCount={workers.length}
        grantsCount={grants.length}
        syncStatus={liveSyncStatus}
        authMode={session.authMode}
        theme={theme}
        onChangeTheme={setTheme}
        onLogout={() => void handleLogout()}
        onCreateBot={openNewBotModal}
        onCreateWorker={openNewWorkerModal}
        onCreateGrant={() => openGrantModal()}
        canCreateGrant={bots.length > 0 && workers.length > 0}
      >
        {activeTab === "overview" ? (
          <OverviewView
            bots={bots}
            workers={workers}
            grants={grants}
            publicBaseUrl={session.publicBaseUrl}
            onSelectTab={selectTab}
            onAddBot={openNewBotModal}
            onAddWorker={openNewWorkerModal}
            onEditGrant={(g) => openGrantModal(g)}
            onConnectPair={(bId, wId) => openGrantModal(undefined, { botId: bId, workerId: wId })}
          />
        ) : null}

        {activeTab === "bots" ? (
          <BotsView
            bots={bots}
            workers={workers}
            grants={grants}
            publicBaseUrl={session.publicBaseUrl}
            busyKey={busyKey}
            onAddBot={openNewBotModal}
            onEditBot={openEditBotModal}
            onToggleBot={(bot, enabled) => void handleToggleBot(bot, enabled)}
            onSyncBot={(bot) => void handleSyncBot(bot)}
            onDeleteBot={(bot) =>
              setConfirmState({
                title: `删除 Bot「${bot.id}」？`,
                description: "删除后该 Bot 及其所有可见性规则都会被移除，无法撤销。",
                actionLabel: "确认删除",
                onConfirm: async () => {
                  await apiFetch(`/admin/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
                  notify(`已删除 Bot「${bot.id}」`);
                  await loadDashboard();
                },
              })
            }
            onOpenRoutePreview={(bot) => void openRoutePreview(bot)}
            onOpenGrantFor={(bId, wId) => openGrantModal(undefined, { botId: bId, workerId: wId })}
            routePreviewBot={routePreviewBot}
            routePreview={routePreview}
            onCloseRoutePreview={() => setRoutePreviewBot(null)}
          />
        ) : null}

        {activeTab === "workers" ? (
          <WorkersView
            workers={workers}
            grants={grants}
            busyKey={busyKey}
            pingResults={pingResults}
            onAddWorker={openNewWorkerModal}
            onEditWorker={openEditWorkerModal}
            onToggleWorker={(w, enabled) => void handleToggleWorker(w, enabled)}
            onPingWorker={(w) => void handlePingWorker(w)}
            onRotateToken={(w) => void handleRotateToken(w)}
            onDeleteWorker={(w) =>
              setConfirmState({
                title: `删除 Worker「${w.id}」？`,
                description: "删除后关联的可见性规则与 API Token 会立即失效，无法撤销。",
                actionLabel: "确认删除",
                onConfirm: async () => {
                  await apiFetch(`/admin/workers/${encodeURIComponent(w.id)}`, { method: "DELETE" });
                  notify(`已删除 Worker「${w.id}」`);
                  await loadDashboard();
                },
              })
            }
          />
        ) : null}

        {activeTab === "grants" ? (
          <GrantsView
            bots={bots}
            workers={workers}
            grants={grants}
            busyKey={busyKey}
            onCreateGrant={() => openGrantModal()}
            onEditGrant={(g) => openGrantModal(g)}
            onConnectPair={(bId, wId) => openGrantModal(undefined, { botId: bId, workerId: wId })}
            onToggleGrant={(g, enabled) => void handleToggleGrant(g, enabled)}
            onDeleteGrant={(grant) =>
              setConfirmState({
                title: `移除 ${grant.botId} ↔ ${grant.workerId}？`,
                description: "移除后该 Bot 将不再可见此 Worker，且 Worker 无法再通过该 Bot 主动推送消息。",
                actionLabel: "确认移除",
                onConfirm: async () => {
                  await apiFetch(
                    `/admin/grants/${encodeURIComponent(grant.botId)}/${encodeURIComponent(grant.workerId)}`,
                    { method: "DELETE" },
                  );
                  notify(`已移除规则 ${grant.botId} ↔ ${grant.workerId}`);
                  await loadDashboard();
                },
              })
            }
            onGoToBots={() => selectTab("bots")}
            onGoToWorkers={() => selectTab("workers")}
          />
        ) : null}
      </AppShell>

      {/* Bot Create / Edit Dialog */}
      <M3eDialog
        className="gw-dialog"
        open={botModalOpen}
        dismissible
        closeLabel="关闭"
        onClosed={() => setBotModalOpen(false)}
      >
        <span slot="header">{editingBot ? `编辑 Bot「${editingBot.id}」` : "新增 Bot"}</span>
        <form key={botFormSession} ref={botFormRef} id="gw-bot-form" className="gw-dialog-body" onSubmit={handleSaveBot}>
          <button type="submit" className="gw-sr-only" tabIndex={-1} disabled={botSaving} aria-hidden="true" />

          <div className="gw-form-grid">
            {!editingBot ? (
              <div className="gw-form-row-2">
                <M3eTextField
                  label="Bot ID"
                  placeholder="如 qq-main / tg-main"
                  required
                  value={botId}
                  onInput={(e) => setBotId((e.currentTarget as unknown as { value: string }).value)}
                />
                <M3eDropdown
                  label="聊天平台"
                  value={botPlatform}
                  onChange={(e) => {
                    const v = (e.currentTarget as unknown as { value: string }).value;
                    if (v === "qq" || v === "telegram") setBotPlatform(v);
                  }}
                >
                  <M3eOption value="qq">
                    <M3eIcon slot="icon" variant="rounded" name="forum" />
                    QQ Official Bot
                  </M3eOption>
                  <M3eOption value="telegram">
                    <M3eIcon slot="icon" variant="rounded" name="send" />
                    Telegram Bot
                  </M3eOption>
                </M3eDropdown>
              </div>
            ) : null}

            <M3eTextField
              label="显示名称（可选）"
              placeholder="如 主力 QQ 机器人"
              value={botLabel}
              onInput={(e) => setBotLabel((e.currentTarget as unknown as { value: string }).value)}
            />

            {botPlatform === "qq" ? (
              <>
                <M3eTextField
                  label="QQ AppID"
                  required={!editingBot}
                  value={qqAppId}
                  onInput={(e) => setQqAppId((e.currentTarget as unknown as { value: string }).value)}
                />
                <M3eTextField
                  key={`qq-sec-${botFormSession}`}
                  type="password"
                  passwordToggle
                  label="QQ ClientSecret"
                  required={!editingBot}
                  placeholder={editingBot ? "留空保持不变" : "输入开放平台机器人密钥"}
                  value={qqSecret}
                  onInput={(e) => setQqSecret((e.currentTarget as unknown as { value: string }).value)}
                />
              </>
            ) : (
              <>
                <M3eTextField
                  key={`tg-tok-${botFormSession}`}
                  type="password"
                  passwordToggle
                  label="Telegram Bot Token"
                  required={!editingBot}
                  placeholder={editingBot ? "留空保持不变" : "123456:ABC-DEF..."}
                  value={tgToken}
                  onInput={(e) => setTgToken((e.currentTarget as unknown as { value: string }).value)}
                />
                <M3eTextField
                  key={`tg-sec-${botFormSession}`}
                  type="password"
                  passwordToggle
                  label="Webhook Secret Token"
                  required={!editingBot}
                  placeholder={editingBot ? "留空保持不变" : "8-256 位随机字符串"}
                  value={tgSecret}
                  onInput={(e) => setTgSecret((e.currentTarget as unknown as { value: string }).value)}
                />
                <M3eTextField
                  label="Bot Username（可选）"
                  placeholder="my_bot"
                  hintText="群聊自动去除 @username 后缀"
                  hideSubscript="never"
                  value={tgUsername}
                  onInput={(e) => setTgUsername((e.currentTarget as unknown as { value: string }).value)}
                />
              </>
            )}

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>启用该 Bot</strong>
              </div>
              <M3eSwitch
                icons="both"
                checked={botEnabled}
                onChange={(e) => setBotEnabled((e.currentTarget as unknown as { checked: boolean }).checked)}
              />
            </div>

            {botModalError ? (
              <M3eCallout variant="error">
                <M3eIcon slot="icon" variant="rounded" name="error" />
                {botModalError}
              </M3eCallout>
            ) : null}
          </div>
        </form>
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
          <M3eButton variant="text" onClick={() => setBotModalOpen(false)}>
            取消
          </M3eButton>
          <M3eButton
            type="button"
            variant="filled"
            loading={botSaving}
            disabled={botSaving}
            onClick={() => botFormRef.current?.requestSubmit()}
          >
            {botSaving ? "保存中…" : "保存"}
          </M3eButton>
        </div>
      </M3eDialog>

      {/* Worker Create / Edit Dialog */}
      <M3eDialog
        className="gw-dialog"
        open={workerModalOpen}
        dismissible
        closeLabel="关闭"
        onClosed={() => setWorkerModalOpen(false)}
      >
        <span slot="header">{editingWorker ? `编辑 Worker「${editingWorker.id}」` : "新增 Worker"}</span>
        <form key={workerFormSession} ref={workerFormRef} id="gw-worker-form" className="gw-dialog-body" onSubmit={handleSaveWorker}>
          <button type="submit" className="gw-sr-only" tabIndex={-1} disabled={workerSaving} aria-hidden="true" />

          <div className="gw-form-grid">
            {!editingWorker ? (
              <M3eTextField
                label="Worker ID"
                placeholder="如 arconline / blog / ops"
                required
                value={workerId}
                onInput={(e) => setWorkerId((e.currentTarget as unknown as { value: string }).value)}
              />
            ) : null}

            <M3eTextField
              label="显示名称"
              placeholder="如 ArcOnline"
              required
              value={workerName}
              onInput={(e) => setWorkerName((e.currentTarget as unknown as { value: string }).value)}
            />

            <M3eTextField
              label="简介（显示在 /help 菜单）"
              placeholder="如 成绩同步与查询服务"
              value={workerDesc}
              onInput={(e) => setWorkerDesc((e.currentTarget as unknown as { value: string }).value)}
            />

            <M3eTextField
              label="Inbound Endpoint URL（纯推送可留空）"
              placeholder="https://worker.example.com/api/bot/gateway"
              value={workerUrl}
              onInput={(e) => setWorkerUrl((e.currentTarget as unknown as { value: string }).value)}
            />

            <M3eTextField
              type="password"
              passwordToggle
              label="Signing Secret（可选）"
              placeholder={editingWorker ? "留空保持原密钥不变" : "留空自动生成强随机密钥"}
              value={workerSignSecret}
              onInput={(e) => setWorkerSignSecret((e.currentTarget as unknown as { value: string }).value)}
            />

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>启用该 Worker</strong>
              </div>
              <M3eSwitch
                icons="both"
                checked={workerEnabled}
                onChange={(e) => setWorkerEnabled((e.currentTarget as unknown as { checked: boolean }).checked)}
              />
            </div>

            {workerModalError ? (
              <M3eCallout variant="error">
                <M3eIcon slot="icon" variant="rounded" name="error" />
                {workerModalError}
              </M3eCallout>
            ) : null}
          </div>
        </form>
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
          <M3eButton variant="text" onClick={() => setWorkerModalOpen(false)}>
            取消
          </M3eButton>
          <M3eButton
            type="button"
            variant="filled"
            loading={workerSaving}
            disabled={workerSaving}
            onClick={() => workerFormRef.current?.requestSubmit()}
          >
            {workerSaving ? "保存中…" : "保存"}
          </M3eButton>
        </div>
      </M3eDialog>

      {/* Grant Editor Dialog */}
      <M3eDialog
        className="gw-dialog-wide"
        open={grantModalOpen}
        dismissible
        closeLabel="关闭"
        onClosed={() => setGrantModalOpen(false)}
      >
        <span slot="header">配置可见性策略</span>
        <form ref={grantFormRef} id="gw-grant-form" className="gw-dialog-body" onSubmit={handleSaveGrant}>
          <button type="submit" className="gw-sr-only" tabIndex={-1} disabled={grantSaving} aria-hidden="true" />

          <div className="gw-form-grid">
            <div className="gw-form-row-2">
              <M3eDropdown
                label="Bot 入口"
                value={grantBotId}
                onChange={(e) => {
                  const nextBot = (e.currentTarget as unknown as { value: string }).value;
                  if (nextBot && nextBot !== grantBotId) {
                    applyGrantDraft(nextBot, grantWorkerId);
                  }
                }}
              >
                {bots.map((b) => (
                  <M3eOption key={b.id} value={b.id}>
                    {b.label ? `${b.label} (${b.id})` : `${b.id} (${b.platform})`}
                  </M3eOption>
                ))}
              </M3eDropdown>

              <M3eDropdown
                label="Worker 提供方"
                value={grantWorkerId}
                onChange={(e) => {
                  const nextWorker = (e.currentTarget as unknown as { value: string }).value;
                  if (nextWorker && nextWorker !== grantWorkerId) {
                    applyGrantDraft(grantBotId, nextWorker);
                  }
                }}
              >
                {workers.map((w) => (
                  <M3eOption key={w.id} value={w.id}>
                    {w.name} ({w.id})
                  </M3eOption>
                ))}
              </M3eDropdown>
            </div>

            <div className="gw-field-group">
              <span className="gw-field-label">入站路由模式</span>
              <div className="gw-mode-grid" role="radiogroup" aria-label="入站路由模式">
                {ALL_MODES.map((m) => {
                  const selected = grantMode === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`gw-mode-option${selected ? " selected" : ""}`}
                      onClick={() => setGrantMode(m)}
                    >
                      <span className="gw-mode-option-head">
                        <M3eIcon variant="rounded" name={MODE_ICONS[m]} filled={selected} />
                        {MODE_LABELS[m]}
                      </span>
                      <small>{MODE_DESCRIPTIONS[m]}</small>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="gw-form-row-2">
              <M3eTextField
                label="命令前缀覆盖（可选）"
                placeholder="/arc"
                hintText="留空沿用 Manifest namespace"
                hideSubscript="never"
                value={grantPrefix}
                onInput={(e) => setGrantPrefix((e.currentTarget as unknown as { value: string }).value)}
              />

              <M3eNumberField
                label="优先级（越小越优先）"
                hintText="0–10000，留空默认 100"
                hideSubscript="never"
                min={0}
                max={10000}
                step={1}
                value={grantPriority}
                onInput={(e) => {
                  const val = (e.currentTarget as unknown as { value: number | null }).value;
                  if (val === null) {
                    setGrantPriority(null);
                  } else if (typeof val === "number" && !Number.isNaN(val)) {
                    setGrantPriority(val);
                  }
                }}
                onChange={(e) => {
                  const val = (e.currentTarget as unknown as { value: number | null }).value;
                  if (val === null) {
                    setGrantPriority(null);
                  } else if (typeof val === "number" && !Number.isNaN(val)) {
                    setGrantPriority(val);
                  }
                }}
              />
            </div>

            <div className="gw-field-group">
              <span className="gw-field-label">入站允许场景</span>
              <M3eFilterChipSet multi aria-label="入站允许场景">
                <M3eFilterChip
                  selected={grantAllowC2C}
                  onChange={(e) =>
                    setGrantAllowC2C((e.currentTarget as unknown as { selected: boolean }).selected)
                  }
                >
                  <M3eIcon slot="icon" variant="rounded" name="person" />
                  私聊 (c2c)
                </M3eFilterChip>
                <M3eFilterChip
                  selected={grantAllowGroup}
                  onChange={(e) =>
                    setGrantAllowGroup((e.currentTarget as unknown as { selected: boolean }).selected)
                  }
                >
                  <M3eIcon slot="icon" variant="rounded" name="group" />
                  群聊 (group)
                </M3eFilterChip>
              </M3eFilterChipSet>
            </div>

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>暴露顶层命令别名</strong>
                <small>关闭后仅允许前缀调用</small>
              </div>
              <M3eSwitch
                icons="both"
                checked={grantExposeAliases}
                onChange={(e) =>
                  setGrantExposeAliases((e.currentTarget as unknown as { checked: boolean }).checked)
                }
              />
            </div>

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>允许主动推送</strong>
                <small>允许调用 /v1/bots/:botId/messages</small>
              </div>
              <M3eSwitch
                icons="both"
                checked={grantProactive}
                onChange={(e) =>
                  setGrantProactive((e.currentTarget as unknown as { checked: boolean }).checked)
                }
              />
            </div>

            {grantProactive ? (
              <div className="gw-field-group">
                <span className="gw-field-label">主动推送允许场景</span>
                <M3eFilterChipSet multi aria-label="主动推送允许场景">
                  <M3eFilterChip
                    selected={grantProactiveC2C}
                    onChange={(e) =>
                      setGrantProactiveC2C((e.currentTarget as unknown as { selected: boolean }).selected)
                    }
                  >
                    <M3eIcon slot="icon" variant="rounded" name="person" />
                    私聊推送
                  </M3eFilterChip>
                  <M3eFilterChip
                    selected={grantProactiveGroup}
                    onChange={(e) =>
                      setGrantProactiveGroup((e.currentTarget as unknown as { selected: boolean }).selected)
                    }
                  >
                    <M3eIcon slot="icon" variant="rounded" name="group" />
                    群聊推送
                  </M3eFilterChip>
                </M3eFilterChipSet>
              </div>
            ) : null}

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>启用规则</strong>
              </div>
              <M3eSwitch
                icons="both"
                checked={grantEnabled}
                onChange={(e) => setGrantEnabled((e.currentTarget as unknown as { checked: boolean }).checked)}
              />
            </div>

            {grantModalError ? (
              <M3eCallout variant="error">
                <M3eIcon slot="icon" variant="rounded" name="error" />
                {grantModalError}
              </M3eCallout>
            ) : null}
          </div>
        </form>
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
          <M3eButton variant="text" onClick={() => setGrantModalOpen(false)}>
            取消
          </M3eButton>
          <M3eButton
            type="button"
            variant="filled"
            loading={grantSaving}
            disabled={grantSaving}
            onClick={() => grantFormRef.current?.requestSubmit()}
          >
            {grantSaving ? "保存中…" : "保存规则"}
          </M3eButton>
        </div>
      </M3eDialog>

      {/* Global One-time Worker Secret Reveal Dialog (always available from any tab/FAB) */}
      <M3eDialog
        className="gw-dialog-wide"
        open={Boolean(revealedSecret)}
        disableClose
        onClosed={() => setRevealedSecret(null)}
      >
        <span slot="header">{revealedSecret?.title}</span>
        {revealedSecret ? (
          <div key={secretRevealSession} className="gw-dialog-body">
            <M3eCallout variant="tertiary">
              <M3eIcon slot="icon" variant="rounded" name="security" />
              <span slot="label">凭据仅展示一次</span>
              关闭此弹窗后网关不会再返回明文 API Token，请立即写入目标 Worker 的环境变量中。
            </M3eCallout>

            <div className="gw-secret-card">
              <div className="gw-secret-header">
                <span>BOT_GATEWAY_API_TOKEN（Worker → Gateway Bearer）</span>
                <div className="gw-action-row">
                  <M3eButton variant="text" size="extra-small" toggle selected={apiSecretRevealed}>
                    显示明文
                    <span slot="selected">隐藏明文</span>
                    <M3eSecretToggle htmlFor="gw-reveal-api-token" />
                  </M3eButton>
                  <M3eButton
                    variant="tonal"
                    size="extra-small"
                    onClick={() => void copyToClipboard(revealedSecret.apiToken, "已复制 API Token")}
                  >
                    <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                    复制
                  </M3eButton>
                </div>
              </div>
              <M3eSecret
                id="gw-reveal-api-token"
                className="gw-secret-value"
                revealed={apiSecretRevealed}
                onRevealed={() => setApiSecretRevealed(true)}
                onConcealed={() => setApiSecretRevealed(false)}
              >
                <span slot="placeholder">gw_wrk_••••••••••••••••••••••••••••••••</span>
                <span>{revealedSecret.apiToken}</span>
              </M3eSecret>
            </div>

            {revealedSecret.signingSecret ? (
              <div className="gw-secret-card">
                <div className="gw-secret-header">
                  <span>BOT_GATEWAY_SIGNING_SECRET（Gateway → Worker HMAC）</span>
                  <div className="gw-action-row">
                    <M3eButton variant="text" size="extra-small" toggle selected={signSecretRevealed}>
                      显示明文
                      <span slot="selected">隐藏明文</span>
                      <M3eSecretToggle htmlFor="gw-reveal-sign-secret" />
                    </M3eButton>
                    <M3eButton
                      variant="tonal"
                      size="extra-small"
                      onClick={() =>
                        void copyToClipboard(revealedSecret.signingSecret!, "已复制 Signing Secret")
                      }
                    >
                      <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                      复制
                    </M3eButton>
                  </div>
                </div>
                <M3eSecret
                  id="gw-reveal-sign-secret"
                  className="gw-secret-value"
                  revealed={signSecretRevealed}
                  onRevealed={() => setSignSecretRevealed(true)}
                  onConcealed={() => setSignSecretRevealed(false)}
                >
                  <span slot="placeholder">gw_sec_••••••••••••••••••••••••••••••••</span>
                  <span>{revealedSecret.signingSecret}</span>
                </M3eSecret>
              </div>
            ) : null}

            <div className="gw-field-group">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span className="gw-field-label">.env 快捷片段</span>
                <M3eButton
                  variant="outlined"
                  size="extra-small"
                  onClick={() => void copyToClipboard(envSnippetReal, "已复制 .env 配置片段")}
                >
                  <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                  一键复制 .env
                </M3eButton>
              </div>
              <pre className="gw-env-pre">{envSnippetDisplay}</pre>
            </div>
          </div>
        ) : null}
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
          <M3eButton variant="filled" onClick={() => setRevealedSecret(null)}>
            <M3eIcon slot="icon" variant="rounded" name="done_all" />
            我已妥善保存
          </M3eButton>
        </div>
      </M3eDialog>

      {/* Destructive Confirm Dialog */}
      <M3eDialog
        className="gw-dialog"
        alert
        open={Boolean(confirmState)}
        disableClose={confirmPending}
        onClosed={() => {
          if (!confirmPending) setConfirmState(null);
        }}
      >
        <span slot="header">{confirmState?.title}</span>
        <div className="gw-dialog-body">
          <M3eCallout variant="error">
            <M3eIcon slot="icon" variant="rounded" name="warning" />
            {confirmState?.description}
          </M3eCallout>
        </div>
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", gap: 8, width: "100%" }}>
          <M3eButton
            variant="text"
            disabled={confirmPending}
            onClick={() => setConfirmState(null)}
          >
            取消
          </M3eButton>
          <M3eButton
            variant="filled"
            loading={confirmPending}
            disabled={confirmPending}
            style={{
              "--m3e-filled-button-container-color": "var(--md-sys-color-error)",
              "--m3e-filled-button-label-text-color": "var(--md-sys-color-on-error)",
            } as React.CSSProperties}
            onClick={async () => {
              if (!confirmState) return;
              setConfirmPending(true);
              try {
                await confirmState.onConfirm();
                setConfirmState(null);
              } catch (error) {
                notify(error instanceof Error ? error.message : "操作失败", 4200);
              } finally {
                setConfirmPending(false);
              }
            }}
          >
            {confirmPending ? "处理中…" : confirmState?.actionLabel}
          </M3eButton>
        </div>
      </M3eDialog>
    </>
  );
}

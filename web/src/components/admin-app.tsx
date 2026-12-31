import "@m3e/web/theme";
import "@m3e/web/snackbar";
import "@/lib/icons";

import * as React from "react";
import {
  BotEditorDialog,
  ConfirmActionDialog,
  GrantEditorDialog,
  RoutePreviewDialog,
  SecretRevealDialog,
  WorkerEditorDialog,
  type ConfirmDialogState,
  type RevealedSecretPayload,
} from "@/components/admin-dialogs";
import { AppShell, type NavTab } from "@/components/app-shell";
import { LoginView, SessionLoadingView } from "@/components/auth-view";
import { BotsView } from "@/components/bots-view";
import { GrantsView, type GrantsDisplayMode } from "@/components/grants-view";
import { MonitorView } from "@/components/monitor-view";
import { OverviewView } from "@/components/overview-view";
import { WorkersView } from "@/components/workers-view";
import {
  apiFetch,
  notify,
  type BotItem,
  type GrantItem,
  type PingResult,
  type RoutingPreview,
  type SessionInfo,
  type WorkerItem,
} from "@/lib/api";
import { broadcastAdminLogout, startAdminEventStream, type LiveSyncStatus } from "@/lib/live-sync";
import { applyThemeToRoot, loadThemeSettings, type ThemeSettings } from "@/lib/theme";

function parseHashTab(): NavTab {
  const raw = window.location.hash.replace(/^#\/?/, "").toLowerCase();
  if (raw === "bots" || raw === "workers" || raw === "grants" || raw === "monitor") return raw;
  return "overview";
}

interface BotModalState {
  sessionId: number;
  editingBot: BotItem | null;
}

interface WorkerModalState {
  sessionId: number;
  editingWorker: WorkerItem | null;
}

interface GrantModalState {
  sessionId: number;
  existing?: GrantItem;
  presetPair?: { botId?: string; workerId?: string };
}

export function AdminApp() {
  const [theme, setTheme] = React.useState<ThemeSettings>(() => loadThemeSettings());
  const [activeTab, setActiveTab] = React.useState<NavTab>(() => parseHashTab());
  const [grantsDisplayMode, setGrantsDisplayMode] = React.useState<GrantsDisplayMode>("mesh");
  const [visitedTabs, setVisitedTabs] = React.useState<Set<NavTab>>(() => new Set([activeTab]));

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
  const modalSeqRef = React.useRef(1);

  const [loginSecret, setLoginSecret] = React.useState("");
  const [loginError, setLoginError] = React.useState("");
  const [loginPending, setLoginPending] = React.useState(false);

  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [pingResults, setPingResults] = React.useState<Record<string, PingResult>>({});

  // Route preview modal state
  const [routePreviewBot, setRoutePreviewBot] = React.useState<BotItem | null>(null);
  const [routePreview, setRoutePreview] = React.useState<RoutingPreview | null>(null);

  const [botModal, setBotModal] = React.useState<BotModalState | null>(null);
  const [workerModal, setWorkerModal] = React.useState<WorkerModalState | null>(null);
  const [grantModal, setGrantModal] = React.useState<GrantModalState | null>(null);
  const [revealedSecret, setRevealedSecret] = React.useState<
    (RevealedSecretPayload & { sessionId: number }) | null
  >(null);
  const [confirmState, setConfirmState] = React.useState<ConfirmDialogState | null>(null);

  React.useEffect(() => {
    applyThemeToRoot(theme);
  }, [theme]);

  React.useEffect(() => {
    const onHash = () => {
      const next = parseHashTab();
      setActiveTab(next);
      setVisitedTabs((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const selectTab = React.useCallback((tab: NavTab) => {
    setActiveTab(tab);
    setVisitedTabs((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
    if (window.location.hash !== `#${tab}`) {
      window.history.replaceState(null, "", `#${tab}`);
    }
  }, []);

  const openMesh = React.useCallback(() => {
    setGrantsDisplayMode("mesh");
    selectTab("grants");
  }, [selectTab]);
  const goToBots = React.useCallback(() => selectTab("bots"), [selectTab]);
  const goToWorkers = React.useCallback(() => selectTab("workers"), [selectTab]);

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
      setVisitedTabs(new Set([parseHashTab()]));
      setGrantsDisplayMode("mesh");
      setBotModal(null);
      setWorkerModal(null);
      setGrantModal(null);
      setRevealedSecret(null);
      setConfirmState(null);
      setRoutePreviewBot(null);
      setRoutePreview(null);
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

  const handleLogout = React.useCallback(async () => {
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
  }, []);

  // --- Dialog launchers ---

  const openNewBotModal = React.useCallback(() => {
    setBotModal({ sessionId: ++modalSeqRef.current, editingBot: null });
  }, []);

  const openEditBotModal = React.useCallback((bot: BotItem) => {
    setBotModal({ sessionId: ++modalSeqRef.current, editingBot: bot });
  }, []);

  const openNewWorkerModal = React.useCallback(() => {
    setWorkerModal({ sessionId: ++modalSeqRef.current, editingWorker: null });
  }, []);

  const openEditWorkerModal = React.useCallback((worker: WorkerItem) => {
    setWorkerModal({ sessionId: ++modalSeqRef.current, editingWorker: worker });
  }, []);

  const openGrantModal = React.useCallback(
    (existing?: GrantItem, presetPair?: { botId?: string; workerId?: string }) => {
      setGrantModal({ sessionId: ++modalSeqRef.current, existing, presetPair });
    },
    [],
  );

  const openNewGrantModal = React.useCallback(() => {
    openGrantModal();
  }, [openGrantModal]);

  const openConnectPairModal = React.useCallback(
    (botId: string, workerId?: string) => {
      openGrantModal(undefined, { botId, ...(workerId ? { workerId } : {}) });
    },
    [openGrantModal],
  );

  const showRevealedSecret = React.useCallback((payload: RevealedSecretPayload) => {
    setRevealedSecret({ ...payload, sessionId: ++modalSeqRef.current });
  }, []);

  // --- Entity action handlers ---

  const handleToggleBot = React.useCallback(async (bot: BotItem, enabled: boolean) => {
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
  }, [loadDashboard]);

  const handleSyncBot = React.useCallback(async (bot: BotItem) => {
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
          (bot.platform === "qq"
            ? `已同步「${bot.id}」指令面板（共 ${res.commandsSynced ?? 0} 项）`
            : `已同步「${bot.id}」：Webhook ${res.webhookSynced ? "已注册" : "已跳过"}，指令菜单 ${res.commandsSynced ?? 0} 条`),
        5200,
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : "同步失败", 4500);
    } finally {
      setBusyKey(null);
    }
  }, []);

  const handleDeleteBot = React.useCallback((bot: BotItem) => {
    setConfirmState({
      title: `删除 Bot「${bot.id}」？`,
      description: "删除后该 Bot 及其所有可见性规则都会被移除，无法撤销。",
      actionLabel: "确认删除",
      onConfirm: async () => {
        await apiFetch(`/admin/bots/${encodeURIComponent(bot.id)}`, { method: "DELETE" });
        notify(`已删除 Bot「${bot.id}」`);
        await loadDashboard();
      },
    });
  }, [loadDashboard]);

  const openRoutePreview = React.useCallback(async (bot: BotItem) => {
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
  }, []);

  const closeRoutePreview = React.useCallback(() => {
    routePreviewReqRef.current += 1;
    setRoutePreview(null);
    setRoutePreviewBot(null);
  }, []);

  const handleToggleWorker = React.useCallback(async (worker: WorkerItem, enabled: boolean) => {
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
  }, [loadDashboard]);

  const handlePingWorker = React.useCallback(async (worker: WorkerItem) => {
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
  }, [loadDashboard]);

  const handleRotateToken = React.useCallback(async (worker: WorkerItem) => {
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
  }, [showRevealedSecret]);

  const handleDeleteWorker = React.useCallback((w: WorkerItem) => {
    setConfirmState({
      title: `删除 Worker「${w.id}」？`,
      description: "删除后关联的可见性规则与 API Token 会立即失效，无法撤销。",
      actionLabel: "确认删除",
      onConfirm: async () => {
        await apiFetch(`/admin/workers/${encodeURIComponent(w.id)}`, { method: "DELETE" });
        notify(`已删除 Worker「${w.id}」`);
        await loadDashboard();
      },
    });
  }, [loadDashboard]);

  const handleToggleGrant = React.useCallback(async (grant: GrantItem, enabled: boolean) => {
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
            alertTarget: grant.alertTarget,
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
  }, [loadDashboard]);

  const handleDeleteGrant = React.useCallback((grant: GrantItem) => {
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
    });
  }, [loadDashboard]);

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
        onLogout={handleLogout}
        onCreateBot={openNewBotModal}
        onCreateWorker={openNewWorkerModal}
        onCreateGrant={openNewGrantModal}
        canCreateGrant={bots.length > 0 && workers.length > 0}
      >
        {visitedTabs.has("overview") ? (
          <div className="gw-tab-panel" hidden={activeTab !== "overview"}>
            <OverviewView
              bots={bots}
              workers={workers}
              grants={grants}
              publicBaseUrl={session.publicBaseUrl}
              onOpenMesh={openMesh}
              onSelectTab={selectTab}
              onAddBot={openNewBotModal}
              onAddWorker={openNewWorkerModal}
              onEditGrant={openGrantModal}
              onConnectPair={openConnectPairModal}
            />
          </div>
        ) : null}

        {activeTab === "monitor" ? <MonitorView bots={bots} workers={workers} /> : null}

        {visitedTabs.has("bots") ? (
          <div className="gw-tab-panel" hidden={activeTab !== "bots"}>
            <BotsView
              bots={bots}
              grants={grants}
              publicBaseUrl={session.publicBaseUrl}
              busyKey={busyKey}
              onAddBot={openNewBotModal}
              onEditBot={openEditBotModal}
              onToggleBot={handleToggleBot}
              onSyncBot={handleSyncBot}
              onDeleteBot={handleDeleteBot}
              onOpenRoutePreview={openRoutePreview}
              onOpenGrantFor={openConnectPairModal}
            />
          </div>
        ) : null}

        {visitedTabs.has("workers") ? (
          <div className="gw-tab-panel" hidden={activeTab !== "workers"}>
            <WorkersView
              workers={workers}
              grants={grants}
              busyKey={busyKey}
              pingResults={pingResults}
              onAddWorker={openNewWorkerModal}
              onEditWorker={openEditWorkerModal}
              onToggleWorker={handleToggleWorker}
              onPingWorker={handlePingWorker}
              onRotateToken={handleRotateToken}
              onDeleteWorker={handleDeleteWorker}
            />
          </div>
        ) : null}

        {visitedTabs.has("grants") ? (
          <div className="gw-tab-panel" hidden={activeTab !== "grants"}>
            <GrantsView
              displayMode={grantsDisplayMode}
              onDisplayModeChange={setGrantsDisplayMode}
              bots={bots}
              workers={workers}
              grants={grants}
              busyKey={busyKey}
              onCreateGrant={openNewGrantModal}
              onEditGrant={openGrantModal}
              onConnectPair={openConnectPairModal}
              onToggleGrant={handleToggleGrant}
              onDeleteGrant={handleDeleteGrant}
              onGoToBots={goToBots}
              onGoToWorkers={goToWorkers}
            />
          </div>
        ) : null}
      </AppShell>

      {botModal ? (
        <BotEditorDialog
          key={botModal.sessionId}
          editingBot={botModal.editingBot}
          onClose={() => setBotModal(null)}
          onSaved={loadDashboard}
        />
      ) : null}

      {workerModal ? (
        <WorkerEditorDialog
          key={workerModal.sessionId}
          editingWorker={workerModal.editingWorker}
          onClose={() => setWorkerModal(null)}
          onSaved={loadDashboard}
          onRevealSecret={showRevealedSecret}
        />
      ) : null}

      {grantModal ? (
        <GrantEditorDialog
          key={grantModal.sessionId}
          bots={bots}
          workers={workers}
          grants={grants}
          existing={grantModal.existing}
          presetPair={grantModal.presetPair}
          onClose={() => setGrantModal(null)}
          onSaved={loadDashboard}
        />
      ) : null}

      {revealedSecret ? (
        <SecretRevealDialog
          key={revealedSecret.sessionId}
          payload={revealedSecret}
          onClose={() => setRevealedSecret(null)}
        />
      ) : null}

      {confirmState ? (
        <ConfirmActionDialog
          state={confirmState}
          onClose={() => setConfirmState(null)}
        />
      ) : null}

      {routePreviewBot ? (
        <RoutePreviewDialog
          key={routePreviewBot.id}
          bot={routePreviewBot}
          preview={routePreview}
          workers={workers}
          grants={grants}
          busyKey={busyKey}
          onSyncBot={handleSyncBot}
          onOpenGrantFor={openConnectPairModal}
          onClose={closeRoutePreview}
        />
      ) : null}
    </>
  );
}

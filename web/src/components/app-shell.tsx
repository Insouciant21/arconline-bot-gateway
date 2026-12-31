import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eFab } from "@m3e/react/fab";
import { M3eFabMenu, M3eFabMenuItem, M3eFabMenuTrigger } from "@m3e/react/fab-menu";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eMenu, M3eMenuItem, M3eMenuTrigger } from "@m3e/react/menu";
import { M3eNavBar, M3eNavItem } from "@m3e/react/nav-bar";
import { M3eNavRail } from "@m3e/react/nav-rail";
import { M3eThemeIcon } from "@m3e/react/theme";
import { M3eTooltip } from "@m3e/react/tooltip";
import { BrandMark } from "@/components/brand-mark";
import ThemeStudioDialog from "@/components/theme-studio-dialog";
import type { LiveSyncStatus } from "@/lib/live-sync";
import type { ColorScheme, ThemeSettings } from "@/lib/theme";

export type NavTab = "overview" | "monitor" | "bots" | "workers" | "grants";

interface AppShellProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  botsCount: number;
  workersCount: number;
  grantsCount: number;
  syncStatus: LiveSyncStatus;
  authMode?: "access" | "password";
  theme: ThemeSettings;
  onChangeTheme: (next: ThemeSettings) => void;
  onLogout: () => void;
  onCreateBot: () => void;
  onCreateWorker: () => void;
  onCreateGrant: () => void;
  canCreateGrant: boolean;
  children: React.ReactNode;
}

const TAB_META: Record<NavTab, { label: string; title: string; icon: string }> = {
  overview: {
    label: "总览",
    title: "网关总览",
    icon: "dashboard",
  },
  monitor: {
    label: "监控",
    title: "请求监控",
    icon: "speed",
  },
  bots: {
    label: "Bots",
    title: "Bots",
    icon: "smart_toy",
  },
  workers: {
    label: "Workers",
    title: "Workers",
    icon: "dns",
  },
  grants: {
    label: "可见性",
    title: "可见性拓扑",
    icon: "hub",
  },
};

const NAV_ORDER: readonly NavTab[] = ["overview", "monitor", "bots", "workers", "grants"];

export const AppShell = React.memo(function AppShell({
  activeTab,
  onSelectTab,
  botsCount,
  workersCount,
  grantsCount,
  syncStatus,
  authMode,
  theme,
  onChangeTheme,
  onLogout,
  onCreateBot,
  onCreateWorker,
  onCreateGrant,
  canCreateGrant,
  children,
}: AppShellProps) {
  const [railExpanded, setRailExpanded] = React.useState<boolean>(() => {
    try {
      return window.innerWidth >= 1280;
    } catch {
      return true;
    }
  });
  const [themeOpen, setThemeOpen] = React.useState(false);

  const currentMeta = TAB_META[activeTab];

  const cycleScheme = React.useCallback(() => {
    const order: ColorScheme[] = ["auto", "light", "dark"];
    const next = order[(order.indexOf(theme.scheme) + 1) % order.length];
    onChangeTheme({ ...theme, scheme: next });
  }, [onChangeTheme, theme]);

  const schemeIcon =
    theme.scheme === "dark" ? "dark_mode" : theme.scheme === "light" ? "light_mode" : "contrast";
  const schemeLabel =
    theme.scheme === "dark" ? "深色模式" : theme.scheme === "light" ? "浅色模式" : "跟随系统";

  const countFor = (tab: NavTab): number | null => {
    if (tab === "bots") return botsCount;
    if (tab === "workers") return workersCount;
    if (tab === "grants") return grantsCount;
    return null;
  };

  return (
    <div className="gw-shell">
      {/* Desktop Navigation Rail */}
      <aside className={`gw-rail-column${railExpanded ? " expanded" : ""}`} aria-label="主导航">
        <div className="gw-rail-top">
          <div className="gw-rail-brand">
            <M3eIconButton
              id="gw-rail-toggle-btn"
              toggle
              selected={railExpanded}
              aria-label={railExpanded ? "收起侧栏" : "展开侧栏"}
              onClick={() => setRailExpanded((v) => !v)}
            >
              <M3eIcon variant="rounded" name="menu" />
              <M3eIcon slot="selected" variant="rounded" name="menu_open" />
            </M3eIconButton>
            {railExpanded ? (
              <>
                <BrandMark size={34} />
                <div className="gw-rail-brand-text">
                  <strong>Bot Gateway</strong>
                </div>
              </>
            ) : null}
          </div>

          <div className="gw-rail-fab-wrap">
            {railExpanded ? (
              <M3eButton variant="filled" size="small" className="gw-rail-create-btn">
                <M3eIcon slot="icon" variant="rounded" name="add" />
                <M3eMenuTrigger htmlFor="gw-rail-create-menu">快速新建</M3eMenuTrigger>
              </M3eButton>
            ) : (
              <>
                <M3eFab
                  id="gw-compact-fab"
                  variant="primary"
                  size="small"
                  aria-label="快速新建"
                >
                  <M3eMenuTrigger htmlFor="gw-rail-create-menu">
                    <M3eIcon variant="rounded" name="add" />
                  </M3eMenuTrigger>
                </M3eFab>
                <M3eTooltip htmlFor="gw-compact-fab" position="after">快速新建</M3eTooltip>
              </>
            )}
            <M3eMenu id="gw-rail-create-menu" positionX="after" positionY="below">
              <M3eMenuItem onClick={onCreateBot}>
                <M3eIcon slot="icon" variant="rounded" name="smart_toy" />
                新增 Bot
              </M3eMenuItem>
              <M3eMenuItem onClick={onCreateWorker}>
                <M3eIcon slot="icon" variant="rounded" name="dns" />
                新增 Worker
              </M3eMenuItem>
              <M3eMenuItem disabled={!canCreateGrant} onClick={onCreateGrant}>
                <M3eIcon slot="icon" variant="rounded" name="add_link" />
                配置可见性授权
              </M3eMenuItem>
            </M3eMenu>
          </div>

          <M3eNavRail
            className="gw-nav-rail"
            mode={railExpanded ? "expanded" : "compact"}
          >
            {NAV_ORDER.map((tab) => {
              const meta = TAB_META[tab];
              const count = countFor(tab);
              const isSelected = activeTab === tab;
              return (
                <M3eNavItem
                  key={tab}
                  selected={isSelected}
                  onClick={() => onSelectTab(tab)}
                >
                  <M3eIcon
                    slot="icon"
                    variant="rounded"
                    name={meta.icon}
                    filled={isSelected}
                  />
                  {railExpanded && count !== null ? `${meta.label} (${count})` : meta.label}
                </M3eNavItem>
              );
            })}
          </M3eNavRail>
        </div>

        <div className="gw-rail-footer">
          <M3eIconButton
            id="gw-theme-btn"
            variant="tonal"
            aria-label="外观与自定义种子色"
            onClick={() => setThemeOpen(true)}
          >
            <M3eThemeIcon color={theme.color} scheme={theme.scheme} variant={theme.variant} />
          </M3eIconButton>
          <M3eTooltip htmlFor="gw-theme-btn" position="after">
            主题与自定义种子色 ({theme.color})
          </M3eTooltip>

          <M3eIconButton
            id="gw-scheme-btn"
            aria-label={`切换明暗模式（当前：${schemeLabel}）`}
            onClick={cycleScheme}
          >
            <M3eIcon variant="rounded" name={schemeIcon} />
          </M3eIconButton>
          <M3eTooltip htmlFor="gw-scheme-btn" position="after">
            {schemeLabel}（点击切换）
          </M3eTooltip>

          <M3eIconButton
            id="gw-logout-btn"
            aria-label="退出登录"
            onClick={onLogout}
          >
            <M3eIcon variant="rounded" name="logout" />
          </M3eIconButton>
          <M3eTooltip htmlFor="gw-logout-btn" position="after">
            退出登录
          </M3eTooltip>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <div className="gw-main-column">
        <div className="gw-workspace-pane">
          <header className="gw-top-bar">
            <div className="gw-top-bar-left">
              <div className="gw-mobile-brand">
                <BrandMark size={36} />
              </div>
              <div className="gw-top-bar-titles">
                <M3eHeading variant="headline" size="small" level={1} emphasized>
                  {currentMeta.title}
                </M3eHeading>
              </div>
            </div>

            <div className="gw-top-bar-actions">
              <M3eIconButton id="gw-mobile-more-btn" aria-label="更多选项">
                <M3eIcon variant="rounded" name="more_vert" />
                <M3eMenuTrigger htmlFor="gw-mobile-more-menu" />
              </M3eIconButton>
              <M3eMenu id="gw-mobile-more-menu" positionX="before" positionY="below">
                <M3eMenuItem onClick={() => setThemeOpen(true)}>
                  <M3eIcon slot="icon" variant="rounded" name="tune" />
                  外观与种子色
                </M3eMenuItem>
                <M3eMenuItem onClick={cycleScheme}>
                  <M3eIcon slot="icon" variant="rounded" name={schemeIcon} />
                  {schemeLabel}
                </M3eMenuItem>
                <M3eMenuItem onClick={onLogout}>
                  <M3eIcon slot="icon" variant="rounded" name="logout" />
                  退出登录
                </M3eMenuItem>
              </M3eMenu>
            </div>
          </header>

          <main className="gw-content-scroll">{children}</main>

          <footer className="gw-footer-bar">
            <span className="gw-footer-left">
              <span>Bot Gateway · Protocol v1</span>
              <span className={`gw-sync-indicator ${syncStatus}`} aria-live="polite">
                <span className="gw-sync-dot" aria-hidden="true" />
                {syncStatus === "live"
                  ? "实时同步"
                  : syncStatus === "reconnecting"
                    ? "正在重连…"
                    : "连接同步中…"}
              </span>
            </span>
            <span>
              {authMode === "access" ? "Cloudflare Access" : "ADMIN_SECRET 会话"}
            </span>
          </footer>
        </div>
      </div>

      {/* Mobile Bottom Navigation and FAB Menu */}
      <div className="gw-mobile-nav-wrap">
        {activeTab !== "monitor" && <div className="gw-mobile-fab-wrap">
          <M3eFab variant="primary" size="small" aria-label="快速新建">
            <M3eFabMenuTrigger htmlFor="gw-mobile-fab-menu">
              <M3eIcon variant="rounded" name="add" />
            </M3eFabMenuTrigger>
          </M3eFab>
          <M3eFabMenu id="gw-mobile-fab-menu" variant="primary">
            <M3eFabMenuItem onClick={onCreateBot}>
              <M3eIcon slot="icon" variant="rounded" name="smart_toy" filled />
              新增 Bot
            </M3eFabMenuItem>
            <M3eFabMenuItem onClick={onCreateWorker}>
              <M3eIcon slot="icon" variant="rounded" name="dns" filled />
              新增 Worker
            </M3eFabMenuItem>
            <M3eFabMenuItem disabled={!canCreateGrant} onClick={onCreateGrant}>
              <M3eIcon slot="icon" variant="rounded" name="add_link" filled />
              配置授权
            </M3eFabMenuItem>
          </M3eFabMenu>
        </div>}
        <M3eNavBar mode="compact">
          {NAV_ORDER.map((tab) => {
            const meta = TAB_META[tab];
            const isSelected = activeTab === tab;
            return (
              <M3eNavItem
                key={tab}
                selected={isSelected}
                onClick={() => onSelectTab(tab)}
              >
                <M3eIcon
                  slot="icon"
                  variant="rounded"
                  name={meta.icon}
                  filled={isSelected}
                />
                {meta.label}
              </M3eNavItem>
            );
          })}
        </M3eNavBar>
      </div>

      {/* Theme Studio Dialog (mounted lazily only while open) */}
      {themeOpen ? (
        <ThemeStudioDialog
          theme={theme}
          onChangeTheme={onChangeTheme}
          onLogout={() => {
            setThemeOpen(false);
            onLogout();
          }}
          onClose={() => setThemeOpen(false)}
        />
      ) : null}
    </div>
  );
});

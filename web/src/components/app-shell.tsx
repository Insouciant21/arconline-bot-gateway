import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eDivider } from "@m3e/react/divider";
import { M3eFab } from "@m3e/react/fab";
import { M3eFabMenu, M3eFabMenuItem, M3eFabMenuTrigger } from "@m3e/react/fab-menu";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eMenu, M3eMenuItem, M3eMenuTrigger } from "@m3e/react/menu";
import { M3eNavBar, M3eNavItem } from "@m3e/react/nav-bar";
import { M3eNavRail } from "@m3e/react/nav-rail";
import { M3eButtonSegment, M3eSegmentedButton } from "@m3e/react/segmented-button";
import { M3eTextField } from "@m3e/react/text-field";
import { M3eThemeIcon } from "@m3e/react/theme";
import { M3eTooltip } from "@m3e/react/tooltip";
import { BrandMark } from "@/components/brand-mark";
import {
  DEFAULT_THEME,
  normalizeHex,
  SEED_PRESETS,
  VARIANT_OPTIONS,
  type ColorScheme,
  type ThemeSettings,
  type ThemeVariant,
} from "@/lib/theme";

export type NavTab = "overview" | "bots" | "workers" | "grants";

interface AppShellProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  botsCount: number;
  workersCount: number;
  grantsCount: number;
  refreshing: boolean;
  authMode?: "access" | "password";
  theme: ThemeSettings;
  onChangeTheme: (next: ThemeSettings) => void;
  onRefresh: () => void;
  onLogout: () => void;
  onCreateBot: () => void;
  onCreateWorker: () => void;
  onCreateGrant: () => void;
  canCreateGrant: boolean;
  children: React.ReactNode;
}

const TAB_META: Record<NavTab, { label: string; title: string; subtitle: string; icon: string }> = {
  overview: {
    label: "总览",
    title: "网关总览",
    subtitle: "多平台 Bot 入口、后端 Worker 能力提供方与 N:M 路由状态",
    icon: "dashboard",
  },
  bots: {
    label: "Bots",
    title: "Bots · 平台入口",
    subtitle: "管理 QQ Official、Telegram 机器人凭据、Webhook 回调与生效指令表",
    icon: "smart_toy",
  },
  workers: {
    label: "Workers",
    title: "Workers · 能力提供方",
    subtitle: "管理交互式业务子站与纯主动推送服务，探测 Manifest 与轮换凭据",
    icon: "dns",
  },
  grants: {
    label: "可见性",
    title: "Bot ↔ Worker 可见性拓扑",
    subtitle: "通过动态网状连接、矩阵或规则列表编排指令路由与主动推送权限",
    icon: "hub",
  },
};

const NAV_ORDER: readonly NavTab[] = ["overview", "bots", "workers", "grants"];

export function AppShell({
  activeTab,
  onSelectTab,
  botsCount,
  workersCount,
  grantsCount,
  refreshing,
  authMode,
  theme,
  onChangeTheme,
  onRefresh,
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
  const [hexDraft, setHexDraft] = React.useState(theme.color);
  const hexFocusedRef = React.useRef(false);

  React.useEffect(() => {
    if (!hexFocusedRef.current) {
      setHexDraft(theme.color);
    }
  }, [theme.color]);

  const currentMeta = TAB_META[activeTab];

  const cycleScheme = () => {
    const order: ColorScheme[] = ["auto", "light", "dark"];
    const next = order[(order.indexOf(theme.scheme) + 1) % order.length];
    onChangeTheme({ ...theme, scheme: next });
  };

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

  const handleHexInput = (raw: string) => {
    setHexDraft(raw);
    const trimmed = raw.trim();
    const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    // Only apply live preview on full 6-digit hex so typing #123456 doesn't expand #123 prematurely.
    if (/^#[0-9a-fA-F]{6}$/.test(withHash)) {
      onChangeTheme({ ...theme, color: withHash.toUpperCase() });
    }
  };

  const handleHexBlur = () => {
    hexFocusedRef.current = false;
    const parsed = normalizeHex(hexDraft);
    if (parsed) {
      setHexDraft(parsed);
      if (parsed !== theme.color) {
        onChangeTheme({ ...theme, color: parsed });
      }
    } else {
      setHexDraft(theme.color);
    }
  };

  const hexInvalid =
    Boolean(hexDraft.trim()) &&
    !normalizeHex(hexDraft) &&
    !/^#?[0-9a-fA-F]{0,6}$/.test(hexDraft.trim());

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
                  <small>Protocol v1 Hub</small>
                </div>
              </>
            ) : null}
          </div>

          <div className="gw-rail-fab-wrap">
            {railExpanded ? (
              <>
                <M3eButton variant="filled" size="small" className="gw-rail-create-btn">
                  <M3eIcon slot="icon" variant="rounded" name="add" />
                  <M3eMenuTrigger htmlFor="gw-rail-create-menu">快速新建</M3eMenuTrigger>
                </M3eButton>
                <M3eMenu id="gw-rail-create-menu">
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
              </>
            ) : (
              <>
                <M3eFab
                  id="gw-compact-fab"
                  variant="primary"
                  size="small"
                  aria-label="快速新建"
                >
                  <M3eFabMenuTrigger htmlFor="gw-desktop-fab-menu">
                    <M3eIcon variant="rounded" name="add" />
                  </M3eFabMenuTrigger>
                </M3eFab>
                <M3eTooltip htmlFor="gw-compact-fab" position="after">快速新建</M3eTooltip>
                <M3eFabMenu id="gw-desktop-fab-menu" variant="primary">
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
                    配置可见性授权
                  </M3eFabMenuItem>
                </M3eFabMenu>
              </>
            )}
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
                <span className="gw-top-bar-subtitle">{currentMeta.subtitle}</span>
              </div>
            </div>

            <div className="gw-top-bar-actions">
              <M3eButton
                className="gw-refresh-desktop"
                variant="tonal"
                size="small"
                loading={refreshing}
                disabled={refreshing}
                onClick={onRefresh}
              >
                <M3eIcon slot="icon" variant="rounded" name="refresh" />
                刷新
              </M3eButton>

              <M3eIconButton
                className="gw-refresh-mobile"
                variant="tonal"
                disabled={refreshing}
                aria-label="刷新数据"
                onClick={onRefresh}
              >
                <M3eIcon variant="rounded" name="refresh" />
              </M3eIconButton>

              <M3eIconButton
                id="gw-topbar-theme-btn"
                variant="outlined"
                aria-label="主题工坊"
                onClick={() => setThemeOpen(true)}
              >
                <M3eIcon variant="rounded" name="palette" />
              </M3eIconButton>
              <M3eTooltip htmlFor="gw-topbar-theme-btn">主题与自定义种子色</M3eTooltip>
            </div>
          </header>

          <main className="gw-content-scroll">{children}</main>

          <footer className="gw-footer-bar">
            <span>Bot Gateway · Protocol v1 · Material 3 Expressive</span>
            <span>
              鉴权：{authMode === "access" ? "Cloudflare Access SSO" : "ADMIN_SECRET 会话"}
            </span>
          </footer>
        </div>
      </div>

      {/* Mobile Floating FAB Menu */}
      <div className="gw-mobile-fab-wrap">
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
      </div>

      {/* Mobile Bottom Navigation Bar */}
      <div className="gw-mobile-nav-wrap">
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

      {/* MD3e Theme Studio Dialog (Custom Seed Color + Scheme + Variant) */}
      <M3eDialog
        className="gw-dialog"
        open={themeOpen}
        dismissible
        closeLabel="关闭主题工坊"
        onClosed={() => setThemeOpen(false)}
      >
        <span slot="header">MD3e 主题与自定义种子色</span>
        <div className="gw-dialog-body">
          <p className="gw-dialog-desc">
            基于 HCT 色彩空间实时派生完整 5 级 Surface Container 与 Expressive 弹簧动效，更改立即持久化到本机浏览器。
          </p>

          <div className="gw-field-group">
            <span className="gw-field-label">明暗外观</span>
            <M3eSegmentedButton>
              <M3eButtonSegment
                checked={theme.scheme === "auto"}
                onClick={() => onChangeTheme({ ...theme, scheme: "auto" })}
              >
                <M3eIcon slot="icon" variant="rounded" name="contrast" />
                跟随系统
              </M3eButtonSegment>
              <M3eButtonSegment
                checked={theme.scheme === "light"}
                onClick={() => onChangeTheme({ ...theme, scheme: "light" })}
              >
                <M3eIcon slot="icon" variant="rounded" name="light_mode" />
                浅色
              </M3eButtonSegment>
              <M3eButtonSegment
                checked={theme.scheme === "dark"}
                onClick={() => onChangeTheme({ ...theme, scheme: "dark" })}
              >
                <M3eIcon slot="icon" variant="rounded" name="dark_mode" />
                深色
              </M3eButtonSegment>
            </M3eSegmentedButton>
          </div>

          <div className="gw-field-group">
            <span className="gw-field-label">自定义种子色（任意 Hex / 取色器）</span>
            <div className="gw-custom-seed-row">
              <label className="gw-color-picker-wrap" title="打开系统取色器">
                <input
                  type="color"
                  className="gw-color-picker-input"
                  value={theme.color}
                  aria-label="选择自定义种子色"
                  onChange={(e) => {
                    const next = e.target.value.toUpperCase();
                    setHexDraft(next);
                    onChangeTheme({ ...theme, color: next });
                  }}
                />
              </label>
              <M3eTextField
                style={{ flex: 1 }}
                label="种子色 Hex"
                value={hexDraft}
                placeholder="#5B52D6"
                error={hexInvalid}
                errorText="请输入 6 位十六进制颜色，如 #5B52D6"
                hintText="输入合法 Hex 或点击左侧色块实时生成动态色板"
                hideSubscript="never"
                onFocus={() => { hexFocusedRef.current = true; }}
                onBlur={handleHexBlur}
                onInput={(e) => handleHexInput((e.currentTarget as unknown as { value: string }).value)}
              />
            </div>
          </div>

          <div className="gw-field-group">
            <span className="gw-field-label">精选种子色预设</span>
            <div className="gw-seed-grid">
              {SEED_PRESETS.map((preset) => {
                const active = theme.color.toUpperCase() === preset.hex.toUpperCase();
                return (
                  <button
                    key={preset.hex}
                    type="button"
                    className={`gw-seed-btn${active ? " active" : ""}`}
                    onClick={() => onChangeTheme({ ...theme, color: preset.hex })}
                  >
                    <M3eThemeIcon color={preset.hex} scheme={theme.scheme} variant={theme.variant} />
                    <span>{preset.name}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="gw-field-group">
            <span className="gw-field-label">MD3e 色板派生风格</span>
            <M3eFilterChipSet aria-label="选择色板派生风格">
              {VARIANT_OPTIONS.map((opt) => (
                <M3eFilterChip
                  key={opt.value}
                  selected={theme.variant === opt.value}
                  onChange={(e) => {
                    const el = e.currentTarget as unknown as { selected: boolean };
                    if (el.selected) onChangeTheme({ ...theme, variant: opt.value as ThemeVariant });
                    else if (theme.variant === opt.value) el.selected = true;
                  }}
                >
                  {opt.label}
                </M3eFilterChip>
              ))}
            </M3eFilterChipSet>
          </div>

          <M3eDivider />

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <M3eButton
              variant="text"
              onClick={() => onChangeTheme(DEFAULT_THEME)}
            >
              <M3eIcon slot="icon" variant="rounded" name="restart_alt" />
              恢复默认
            </M3eButton>
            <M3eButton variant="tonal" onClick={onLogout}>
              <M3eIcon slot="icon" variant="rounded" name="logout" />
              退出登录
            </M3eButton>
          </div>
        </div>
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
          <M3eButton variant="filled" onClick={() => setThemeOpen(false)}>
            完成
          </M3eButton>
        </div>
      </M3eDialog>
    </div>
  );
}

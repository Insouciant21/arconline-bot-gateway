import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCallout } from "@m3e/react/callout";
import { M3eCard } from "@m3e/react/card";
import { M3eChip, M3eChipSet, M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eLoadingIndicator } from "@m3e/react/loading-indicator";
import { M3eMenu, M3eMenuItem, M3eMenuTrigger } from "@m3e/react/menu";
import { M3eSearchBar } from "@m3e/react/search";
import { M3eButtonSegment, M3eSegmentedButton } from "@m3e/react/segmented-button";
import { M3eShape } from "@m3e/react/shape";
import { M3eSplitButton } from "@m3e/react/split-button";
import { M3eSwitch } from "@m3e/react/switch";
import { M3eTooltip } from "@m3e/react/tooltip";
import {
  copyToClipboard,
  PLATFORM_LABELS,
  SCENE_LABELS,
  type BotItem,
  type GrantItem,
  type Platform,
  type RoutingPreview,
  type Scene,
  type WorkerItem,
} from "@/lib/api";

interface BotsViewProps {
  bots: BotItem[];
  workers: WorkerItem[];
  grants: GrantItem[];
  publicBaseUrl: string | null;
  busyKey: string | null;
  onAddBot: () => void;
  onEditBot: (bot: BotItem) => void;
  onToggleBot: (bot: BotItem, enabled: boolean) => void;
  onSyncBot: (bot: BotItem) => void;
  onDeleteBot: (bot: BotItem) => void;
  onOpenRoutePreview: (bot: BotItem) => void;
  onOpenGrantFor: (botId: string, workerId?: string) => void;
  routePreviewBot: BotItem | null;
  routePreview: RoutingPreview | null;
  onCloseRoutePreview: () => void;
}

export function BotsView({
  bots,
  workers,
  grants,
  publicBaseUrl,
  busyKey,
  onAddBot,
  onEditBot,
  onToggleBot,
  onSyncBot,
  onDeleteBot,
  onOpenRoutePreview,
  onOpenGrantFor,
  routePreviewBot,
  routePreview,
  onCloseRoutePreview,
}: BotsViewProps) {
  const [platformFilter, setPlatformFilter] = React.useState<"all" | Platform>("all");
  const [query, setQuery] = React.useState("");
  const [routeScene, setRouteScene] = React.useState<"all" | Scene>("all");

  React.useEffect(() => {
    setRouteScene("all");
  }, [routePreviewBot?.id]);

  const webhookUrlFor = (bot: BotItem) => {
    const base = publicBaseUrl || window.location.origin;
    return `${base}/webhooks/${bot.platform}/${bot.id}`;
  };

  const filteredBots = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots.filter((b) => {
      if (platformFilter !== "all" && b.platform !== platformFilter) return false;
      if (!q) return true;
      return (
        b.id.toLowerCase().includes(q) ||
        (b.label ?? "").toLowerCase().includes(q) ||
        (b.meta.appId ?? "").toLowerCase().includes(q) ||
        (b.meta.botUsername ?? "").toLowerCase().includes(q)
      );
    });
  }, [bots, platformFilter, query]);

  const filteredRoutes = React.useMemo(() => {
    if (!routePreview) return [];
    if (routeScene === "all") return routePreview.routes;
    return routePreview.routes.filter((r) => r.scenes.includes(routeScene));
  }, [routePreview, routeScene]);

  const filteredConflicts = React.useMemo(() => {
    if (!routePreview) return [];
    if (routeScene === "all") return routePreview.conflicts;
    return routePreview.conflicts.filter((c) => !c.scene || c.scene === routeScene);
  }, [routePreview, routeScene]);

  const fallbackByScene = React.useMemo(() => {
    const empty: Record<Scene, string | null> = { c2c: null, group: null };
    if (!routePreviewBot) return empty;
    const activeWorkerIds = new Set(
      workers.filter((w) => w.enabled && Boolean(w.endpointUrl)).map((w) => w.id),
    );
    const botGrants = grants.filter(
      (g) => g.botId === routePreviewBot.id && g.enabled && g.inboundMode !== "disabled" && activeWorkerIds.has(g.workerId),
    );
    const resolveScene = (scene: Scene): string | null => {
      const candidates = botGrants
        .filter((g) => g.allowedScenes.includes(scene))
        .sort((a, b) => a.priority - b.priority || a.workerId.localeCompare(b.workerId));
      const exclusive = candidates.find((g) => g.inboundMode === "exclusive");
      if (exclusive) return exclusive.workerId;
      const fallback = candidates.find((g) => g.inboundMode === "default");
      return fallback?.workerId ?? null;
    };
    return { c2c: resolveScene("c2c"), group: resolveScene("group") };
  }, [grants, routePreviewBot, workers]);

  return (
    <>
      <div className="gw-view-toolbar">
        <div className="gw-view-toolbar-left">
          <M3eSearchBar
            className="gw-search-bar"
            clearable
            onClear={() => setQuery("")}
          >
            <M3eIcon slot="leading" variant="rounded" name="search" />
            <input
              slot="input"
              placeholder="搜索 Bot ID、名称、AppID…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </M3eSearchBar>

          <M3eFilterChipSet aria-label="按平台筛选 Bot">
            {(["all", "qq", "telegram"] as const).map((val) => {
              const label =
                val === "all"
                  ? `全部 (${bots.length})`
                  : val === "qq"
                    ? `QQ Official (${bots.filter((b) => b.platform === "qq").length})`
                    : `Telegram (${bots.filter((b) => b.platform === "telegram").length})`;
              return (
                <M3eFilterChip
                  key={val}
                  selected={platformFilter === val}
                  onChange={(e) => {
                    const el = e.currentTarget as unknown as { selected: boolean };
                    if (el.selected) setPlatformFilter(val);
                    else if (platformFilter === val) el.selected = true;
                  }}
                >
                  {label}
                </M3eFilterChip>
              );
            })}
          </M3eFilterChipSet>
        </div>

        <M3eButton variant="filled" onClick={onAddBot}>
          <M3eIcon slot="icon" variant="rounded" name="add" />
          新增 Bot
        </M3eButton>
      </div>

      {bots.length === 0 ? (
        <div className="gw-empty-state">
          <M3eShape className="gw-empty-shape" name="9-sided-cookie">
            <span className="gw-shape-inner">
              <M3eIcon variant="rounded" name="smart_toy" />
            </span>
          </M3eShape>
          <M3eHeading variant="title" size="large" emphasized>
            尚未注册任何聊天平台 Bot
          </M3eHeading>
          <p>
            接入 QQ Official 或 Telegram 机器人后，网关会统一处理签名校验、媒体中转，并按可见性规则路由到后端 Workers。
          </p>
          <M3eButton variant="filled" onClick={onAddBot}>
            <M3eIcon slot="icon" variant="rounded" name="add" />
            立即注册第一个 Bot
          </M3eButton>
        </div>
      ) : filteredBots.length === 0 ? (
        <div className="gw-empty-state">
          <M3eShape className="gw-empty-shape" name="4-leaf-clover">
            <span className="gw-shape-inner">
              <M3eIcon variant="rounded" name="search" />
            </span>
          </M3eShape>
          <M3eHeading variant="title" size="medium" emphasized>
            没有匹配的 Bot
          </M3eHeading>
          <p>尝试清空搜索关键词或切换平台筛选条件。</p>
          <M3eButton
            variant="tonal"
            onClick={() => {
              setQuery("");
              setPlatformFilter("all");
            }}
          >
            重置筛选
          </M3eButton>
        </div>
      ) : (
        <div className="gw-card-grid">
          {filteredBots.map((bot) => {
            const hookUrl = webhookUrlFor(bot);
            const botGrants = grants.filter((g) => g.botId === bot.id);
            const activeGrantCount = botGrants.filter((g) => g.enabled).length;
            const toggling = busyKey === `toggle-bot:${bot.id}`;
            const syncing = busyKey === `sync:${bot.id}`;
            const menuId = `gw-bot-menu-${bot.id}`;

            return (
              <M3eCard key={bot.id} variant="outlined" className="gw-entity-card">
                <div className="gw-entity-header">
                  <div className="gw-entity-title-row">
                    <M3eShape
                      className={`gw-entity-avatar ${bot.platform}`}
                      name={bot.platform === "qq" ? "4-sided-cookie" : "pill"}
                    >
                      <span className="gw-shape-inner">
                        <M3eIcon
                          variant="rounded"
                          name={bot.platform === "qq" ? "forum" : "send"}
                          filled
                        />
                      </span>
                    </M3eShape>
                    <div className="gw-entity-names">
                      <span className="gw-entity-name">{bot.label || bot.id}</span>
                      <span className="gw-entity-sub gw-mono">{bot.id}</span>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className={`gw-status-pill ${bot.enabled ? "on" : "off"}`}>
                      <span className="gw-dot" />
                      {bot.enabled ? "启用" : "停用"}
                    </span>
                    <M3eSwitch
                      icons="both"
                      checked={bot.enabled}
                      disabled={toggling}
                      aria-label={`切换 Bot ${bot.id} 启用状态`}
                      onChange={(e) => {
                        const checked = (e.currentTarget as unknown as { checked: boolean }).checked;
                        onToggleBot(bot, checked);
                      }}
                    />
                  </div>
                </div>

                <div className="gw-entity-body">
                  <div className="gw-meta-chips">
                    <M3eChipSet>
                      <M3eChip variant="elevated">
                        <M3eIcon slot="icon" variant="rounded" name="smart_toy" />
                        {PLATFORM_LABELS[bot.platform]}
                      </M3eChip>
                      {bot.meta.appId ? (
                        <M3eChip>
                          AppID: {bot.meta.appId}
                        </M3eChip>
                      ) : null}
                      {bot.meta.botUsername ? (
                        <M3eChip>
                          @{bot.meta.botUsername}
                        </M3eChip>
                      ) : null}
                      <M3eChip>
                        <M3eIcon slot="icon" variant="rounded" name="hub" />
                        {activeGrantCount} / {botGrants.length} 授权
                      </M3eChip>
                    </M3eChipSet>
                  </div>

                  <div className="gw-code-pill">
                    <span className="gw-code-pill-text" title={hookUrl}>
                      {hookUrl}
                    </span>
                    <M3eIconButton
                      id={`gw-copy-hook-${bot.id}`}
                      aria-label="复制 Webhook 回调地址"
                      onClick={() => void copyToClipboard(hookUrl, `已复制「${bot.id}」Webhook 回调地址`)}
                    >
                      <M3eIcon variant="rounded" name="content_copy" />
                    </M3eIconButton>
                    <M3eTooltip htmlFor={`gw-copy-hook-${bot.id}`}>复制 Webhook 地址</M3eTooltip>
                  </div>
                </div>

                <div className="gw-entity-actions">
                  <div className="gw-action-row">
                    <M3eSplitButton variant="tonal" size="small">
                      <M3eButton
                        slot="leading-button"
                        onClick={() => onOpenRoutePreview(bot)}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="terminal" />
                        指令表
                      </M3eButton>
                      <M3eIconButton slot="trailing-button" aria-label="更多 Bot 操作">
                        <M3eIcon variant="rounded" name="keyboard_arrow_down" />
                        <M3eMenuTrigger htmlFor={menuId} />
                      </M3eIconButton>
                    </M3eSplitButton>

                    <M3eMenu id={menuId} positionX="before">
                      <M3eMenuItem onClick={() => onEditBot(bot)}>
                        <M3eIcon slot="icon" variant="rounded" name="edit" />
                        编辑 Bot 凭据与信息
                      </M3eMenuItem>
                      <M3eMenuItem onClick={() => onOpenGrantFor(bot.id)}>
                        <M3eIcon slot="icon" variant="rounded" name="add_link" />
                        为此 Bot 配置 Worker 授权
                      </M3eMenuItem>
                      <M3eMenuItem
                        onClick={() => void copyToClipboard(hookUrl, `已复制「${bot.id}」Webhook 地址`)}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                        复制 Webhook 回调 URL
                      </M3eMenuItem>
                      <M3eMenuItem onClick={() => onDeleteBot(bot)}>
                        <M3eIcon slot="icon" variant="rounded" name="delete" />
                        删除 Bot
                      </M3eMenuItem>
                    </M3eMenu>

                    {bot.platform === "telegram" ? (
                      <M3eButton
                        variant="outlined"
                        size="small"
                        loading={syncing}
                        disabled={syncing}
                        onClick={() => onSyncBot(bot)}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="sync" />
                        同步 TG
                      </M3eButton>
                    ) : null}
                  </div>

                  <M3eIconButton
                    id={`gw-edit-bot-${bot.id}`}
                    aria-label="编辑 Bot"
                    onClick={() => onEditBot(bot)}
                  >
                    <M3eIcon variant="rounded" name="edit" />
                  </M3eIconButton>
                  <M3eTooltip htmlFor={`gw-edit-bot-${bot.id}`}>编辑</M3eTooltip>
                </div>
              </M3eCard>
            );
          })}
        </div>
      )}

      {/* Enhanced Route Preview Dialog */}
      <M3eDialog
        className="gw-dialog-wide"
        open={Boolean(routePreviewBot)}
        dismissible
        closeLabel="关闭指令表"
        onClosed={onCloseRoutePreview}
      >
        <span slot="header">
          Bot「{routePreviewBot?.label || routePreviewBot?.id}」生效指令表
        </span>
        <div className="gw-dialog-body">
          <p className="gw-dialog-desc">
            根据当前已启用的可见性授权（Grants）与 Worker Manifest 动态仲裁生成；可按私聊 / 群聊场景分别检视。
          </p>

          {!routePreview ? (
            <div style={{ display: "grid", placeItems: "center", padding: "32px 0", gap: 12 }}>
              <M3eLoadingIndicator variant="contained" />
              <span style={{ fontSize: 13, color: "var(--md-sys-color-on-surface-variant)" }}>
                正在计算路由表…
              </span>
            </div>
          ) : (
            <>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <M3eSegmentedButton>
                  <M3eButtonSegment
                    checked={routeScene === "all"}
                    onClick={() => setRouteScene("all")}
                  >
                    全部场景 ({routePreview.routes.length})
                  </M3eButtonSegment>
                  <M3eButtonSegment
                    checked={routeScene === "c2c"}
                    onClick={() => setRouteScene("c2c")}
                  >
                    <M3eIcon slot="icon" variant="rounded" name="person" />
                    私聊 (c2c)
                  </M3eButtonSegment>
                  <M3eButtonSegment
                    checked={routeScene === "group"}
                    onClick={() => setRouteScene("group")}
                  >
                    <M3eIcon slot="icon" variant="rounded" name="group" />
                    群聊 (group)
                  </M3eButtonSegment>
                </M3eSegmentedButton>

                <div className="gw-meta-chips">
                  {routeScene === "all" ? (
                    fallbackByScene.c2c && fallbackByScene.c2c === fallbackByScene.group ? (
                      <span className="gw-status-pill tertiary">
                        <M3eIcon variant="rounded" name="alt_route" />
                        全场景兜底：{fallbackByScene.c2c}
                      </span>
                    ) : (
                      <>
                        {fallbackByScene.c2c ? (
                          <span className="gw-status-pill tertiary">
                            <M3eIcon variant="rounded" name="alt_route" />
                            私聊兜底：{fallbackByScene.c2c}
                          </span>
                        ) : null}
                        {fallbackByScene.group ? (
                          <span className="gw-status-pill tertiary">
                            <M3eIcon variant="rounded" name="alt_route" />
                            群聊兜底：{fallbackByScene.group}
                          </span>
                        ) : null}
                      </>
                    )
                  ) : fallbackByScene[routeScene] ? (
                    <span className="gw-status-pill tertiary">
                      <M3eIcon variant="rounded" name="alt_route" />
                      {SCENE_LABELS[routeScene]}兜底：{fallbackByScene[routeScene]}
                    </span>
                  ) : null}
                </div>
              </div>

              {filteredConflicts.length > 0 ? (
                <M3eCallout variant="error">
                  <M3eIcon slot="icon" variant="rounded" name="warning" />
                  <span slot="label">检测到 {filteredConflicts.length} 处指令冲突（已按优先级仲裁）</span>
                  <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
                    {filteredConflicts.map((c, idx) => (
                      <div
                        key={`${c.trigger}-${c.scene ?? "all"}-${idx}`}
                        style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                      >
                        <span>
                          <code className="gw-mono">{c.trigger}</code>
                          {c.scene ? ` (${SCENE_LABELS[c.scene]})` : ""} → 胜出：<strong>{c.winnerWorkerId}</strong>，已遮蔽：<strong>{c.shadowedWorkerId}</strong>
                        </span>
                        {routePreviewBot ? (
                          <M3eButton
                            variant="filled"
                            size="extra-small"
                            className="gw-callout-error-btn"
                            onClick={() => {
                              const bid = routePreviewBot.id;
                              onCloseRoutePreview();
                              onOpenGrantFor(bid, c.shadowedWorkerId);
                            }}
                          >
                            调整授权
                          </M3eButton>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </M3eCallout>
              ) : null}

              {filteredRoutes.length === 0 ? (
                <M3eCallout variant="surface">
                  <M3eIcon slot="icon" variant="rounded" name="info" />
                  <span slot="label">当前场景未暴露显式指令</span>
                  请确认已为该 Bot 配置启用状态的可见性授权，并探测同步了对应 Worker 的 Manifest。
                </M3eCallout>
              ) : (
                <div className="gw-route-list">
                  {filteredRoutes.map((r) => (
                    <div key={`${r.trigger}:${r.workerId}:${r.kind}`} className="gw-route-item">
                      <div className="gw-route-top">
                        <div className="gw-meta-chips">
                          <span className={`gw-status-pill ${r.kind === "prefix" ? "primary" : "secondary"}`}>
                            <span className="gw-mono">{r.trigger}</span>
                          </span>
                          <span className="gw-status-pill off">
                            {r.kind === "prefix" ? "前缀路由" : "顶层别名"}
                          </span>
                          <span className="gw-status-pill tertiary">{r.workerName}</span>
                          {r.priority !== undefined ? (
                            <span className="gw-status-pill off gw-mono">P{r.priority}</span>
                          ) : null}
                        </div>
                        <div className="gw-meta-chips">
                          {r.scenes.map((s) => (
                            <span key={s} className="gw-status-pill on">
                              {SCENE_LABELS[s]}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div style={{ fontSize: 13, color: "var(--md-sys-color-on-surface)" }}>
                        {r.description}
                      </div>
                      {r.usage && r.usage !== r.trigger ? (
                        <div style={{ fontSize: 12, color: "var(--md-sys-color-on-surface-variant)" }}>
                          用法：<code className="gw-mono">{r.usage}</code>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div slot="actions" style={{ display: "flex", justifyContent: "space-between", width: "100%", gap: 8 }}>
          <div>
            {routePreviewBot?.platform === "telegram" ? (
              <M3eButton
                variant="tonal"
                loading={busyKey === `sync:${routePreviewBot.id}`}
                disabled={busyKey === `sync:${routePreviewBot.id}`}
                onClick={() => onSyncBot(routePreviewBot)}
              >
                <M3eIcon slot="icon" variant="rounded" name="sync" />
                同步到 Telegram
              </M3eButton>
            ) : null}
          </div>
          <M3eButton variant="filled" onClick={onCloseRoutePreview}>
            关闭
          </M3eButton>
        </div>
      </M3eDialog>
    </>
  );
}

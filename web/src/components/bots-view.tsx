import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eChip, M3eChipSet, M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eMenu, M3eMenuItem, M3eMenuTrigger } from "@m3e/react/menu";
import { M3eSearchBar } from "@m3e/react/search";
import { M3eShape } from "@m3e/react/shape";
import { M3eSplitButton } from "@m3e/react/split-button";
import { M3eSwitch } from "@m3e/react/switch";
import { M3eTooltip } from "@m3e/react/tooltip";
import { BotDebugDialog, type BotDebugMode } from "@/components/bot-debug-dialog";
import {
  copyToClipboard,
  PLATFORM_LABELS,
  type BotItem,
  type GrantItem,
  type Platform,
} from "@/lib/api";

interface BotsViewProps {
  bots: BotItem[];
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
}

export const BotsView = React.memo(function BotsView({
  bots,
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
}: BotsViewProps) {
  const [platformFilter, setPlatformFilter] = React.useState<"all" | Platform>("all");
  const [query, setQuery] = React.useState("");
  const [debug, setDebug] = React.useState<{ botId: string; mode: BotDebugMode } | null>(null);
  const debugBot = debug && bots.find((bot) => bot.id === debug.botId);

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
            尚未注册 Bot
          </M3eHeading>
          <M3eButton variant="filled" onClick={onAddBot}>
            <M3eIcon slot="icon" variant="rounded" name="add" />
            新增 Bot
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
                        <M3eIcon variant="rounded" name={bot.platform} />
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
                        <M3eIcon slot="icon" variant="rounded" name={bot.platform} />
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
                      {bot.enabled && bot.meta.useWebSocket ? (
                        <M3eChip title={bot.runtime?.code}>
                          WebSocket {bot.runtime?.state === "connected" ? "已连接"
                            : bot.runtime?.state === "stopped" ? "已停止"
                            : bot.runtime?.state === "reconnecting" ? "重连中" : "连接中"}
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
                      <M3eMenuItem disabled={!bot.enabled} onClick={() => setDebug({ botId: bot.id, mode: "simulate-route" })}>
                        <M3eIcon slot="icon" variant="rounded" name="alt_route" />
                        路由模拟
                      </M3eMenuItem>
                      <M3eMenuItem disabled={!bot.enabled} onClick={() => setDebug({ botId: bot.id, mode: "test-send" })}>
                        <M3eIcon slot="icon" variant="rounded" name="send" />
                        测试发送
                      </M3eMenuItem>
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

                    {bot.platform === "telegram" || bot.platform === "qq" ? (
                      <M3eButton
                        variant="outlined"
                        size="small"
                        loading={syncing}
                        disabled={syncing}
                        onClick={() => onSyncBot(bot)}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="sync" />
                        {bot.platform === "telegram" ? "同步 TG" : "同步 QQ"}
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
      {debugBot && debug ? <BotDebugDialog key={`${debugBot.id}:${debug.mode}`} bot={debugBot} mode={debug.mode} onClose={() => setDebug(null)} /> : null}
    </>
  );
});

import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eChip, M3eChipSet } from "@m3e/react/chips";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eSearchBar } from "@m3e/react/search";
import { M3eButtonSegment, M3eSegmentedButton } from "@m3e/react/segmented-button";
import { M3eShape } from "@m3e/react/shape";
import { M3eSwitch } from "@m3e/react/switch";
import { M3eTooltip } from "@m3e/react/tooltip";
import { GrantsMesh } from "@/components/grants-mesh";
import {
  MODE_LABELS,
  PLATFORM_LABELS,
  SCENE_LABELS,
  type BotItem,
  type GrantItem,
  type WorkerItem,
} from "@/lib/api";

type GrantsDisplayMode = "mesh" | "matrix" | "list";

interface GrantsViewProps {
  bots: BotItem[];
  workers: WorkerItem[];
  grants: GrantItem[];
  busyKey: string | null;
  onCreateGrant: () => void;
  onEditGrant: (grant: GrantItem) => void;
  onConnectPair: (botId: string, workerId: string) => void;
  onToggleGrant: (grant: GrantItem, enabled: boolean) => void;
  onDeleteGrant: (grant: GrantItem) => void;
  onGoToBots: () => void;
  onGoToWorkers: () => void;
}

export function GrantsView({
  bots,
  workers,
  grants,
  busyKey,
  onCreateGrant,
  onEditGrant,
  onConnectPair,
  onToggleGrant,
  onDeleteGrant,
  onGoToBots,
  onGoToWorkers,
}: GrantsViewProps) {
  const [displayMode, setDisplayMode] = React.useState<GrantsDisplayMode>("mesh");
  const [query, setQuery] = React.useState("");

  const grantMap = React.useMemo(() => {
    const map = new Map<string, GrantItem>();
    for (const g of grants) {
      map.set(`${g.botId}:${g.workerId}`, g);
    }
    return map;
  }, [grants]);

  const filteredGrants = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return grants;
    return grants.filter(
      (g) =>
        g.botId.toLowerCase().includes(q) ||
        g.workerId.toLowerCase().includes(q) ||
        (g.commandPrefix ?? "").toLowerCase().includes(q) ||
        MODE_LABELS[g.inboundMode].includes(q),
    );
  }, [grants, query]);

  const canConfigure = bots.length > 0 && workers.length > 0;

  return (
    <>
      <div className="gw-view-toolbar">
        <div className="gw-view-toolbar-left">
          <M3eSegmentedButton>
            <M3eButtonSegment
              checked={displayMode === "mesh"}
              onClick={() => setDisplayMode("mesh")}
            >
              <M3eIcon slot="icon" variant="rounded" name="hub" />
              网状拓扑
            </M3eButtonSegment>
            <M3eButtonSegment
              checked={displayMode === "matrix"}
              onClick={() => setDisplayMode("matrix")}
            >
              <M3eIcon slot="icon" variant="rounded" name="grid_view" />
              矩阵视图
            </M3eButtonSegment>
            <M3eButtonSegment
              checked={displayMode === "list"}
              onClick={() => setDisplayMode("list")}
            >
              <M3eIcon slot="icon" variant="rounded" name="view_list" />
              规则列表 ({grants.length})
            </M3eButtonSegment>
          </M3eSegmentedButton>

          {displayMode === "list" ? (
            <M3eSearchBar
              className="gw-search-bar"
              clearable
              onClear={() => setQuery("")}
            >
              <M3eIcon slot="leading" variant="rounded" name="search" />
              <input
                slot="input"
                placeholder="筛选 Bot、Worker、前缀…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </M3eSearchBar>
          ) : null}
        </div>

        <M3eButton variant="filled" disabled={!canConfigure} onClick={onCreateGrant}>
          <M3eIcon slot="icon" variant="rounded" name="add_link" />
          配置授权
        </M3eButton>
      </div>

      {!canConfigure ? (
        <div className="gw-empty-state">
          <M3eShape className="gw-empty-shape" name="soft-burst">
            <span className="gw-shape-inner">
              <M3eIcon variant="rounded" name="hub" />
            </span>
          </M3eShape>
          <M3eHeading variant="title" size="large" emphasized>
            需要至少 1 个 Bot 与 1 个 Worker 才能建立连接
          </M3eHeading>
          <p>
            未授权的 Worker 对 Bot 默认完全不可见。请先完成两侧节点注册，再回到此处连线编排路由策略。
          </p>
          <div className="gw-action-row">
            {bots.length === 0 ? (
              <M3eButton variant="filled" onClick={onGoToBots}>
                <M3eIcon slot="icon" variant="rounded" name="smart_toy" />
                去注册 Bot
              </M3eButton>
            ) : null}
            {workers.length === 0 ? (
              <M3eButton variant="tonal" onClick={onGoToWorkers}>
                <M3eIcon slot="icon" variant="rounded" name="dns" />
                去注册 Worker
              </M3eButton>
            ) : null}
          </div>
        </div>
      ) : displayMode === "mesh" ? (
        <GrantsMesh
          bots={bots}
          workers={workers}
          grants={grants}
          onEditGrant={onEditGrant}
          onConnectPair={onConnectPair}
          onToggleGrant={onToggleGrant}
          onDeleteGrant={onDeleteGrant}
        />
      ) : displayMode === "matrix" ? (
        <div className="gw-matrix-wrap">
          <table className="gw-matrix-table">
            <thead>
              <tr>
                <th className="gw-matrix-row-head">Bot ╲ Worker</th>
                {workers.map((w) => (
                  <th key={w.id}>
                    <div style={{ display: "grid", gap: 2 }}>
                      <span>{w.name}</span>
                      <span className="gw-mono" style={{ fontSize: 11, fontWeight: 500, color: "var(--md-sys-color-on-surface-variant)" }}>
                        {w.id}
                      </span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bots.map((bot) => (
                <tr key={bot.id}>
                  <th className="gw-matrix-row-head">
                    <div style={{ display: "grid", gap: 2 }}>
                      <span>{bot.label || bot.id}</span>
                      <span style={{ fontSize: 11, fontWeight: 500, color: "var(--md-sys-color-on-surface-variant)" }}>
                        {PLATFORM_LABELS[bot.platform]} · <code className="gw-mono">{bot.id}</code>
                      </span>
                    </div>
                  </th>
                  {workers.map((worker) => {
                    const grant = grantMap.get(`${bot.id}:${worker.id}`);
                    if (!grant) {
                      return (
                        <td key={worker.id}>
                          <button
                            type="button"
                            className="gw-matrix-cell-btn empty"
                            onClick={() => onConnectPair(bot.id, worker.id)}
                          >
                            <M3eIcon variant="rounded" name="add_link" />
                            <span>点击授权</span>
                          </button>
                        </td>
                      );
                    }
                    return (
                      <td key={worker.id}>
                        <button
                          type="button"
                          className={`gw-matrix-cell-btn mode-${grant.inboundMode}${grant.enabled ? "" : " off"}`}
                          onClick={() => onEditGrant(grant)}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 6 }}>
                            <strong style={{ fontSize: 13 }}>{MODE_LABELS[grant.inboundMode]}</strong>
                            <span className="gw-mono" style={{ fontSize: 11, opacity: 0.85 }}>
                              P{grant.priority}
                            </span>
                          </div>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, fontSize: 11, opacity: 0.88 }}>
                            {grant.inboundMode !== "disabled" ? (
                              <>
                                <span>{grant.allowedScenes.map((s) => SCENE_LABELS[s]).join("/")}</span>
                                {grant.commandPrefix ? <span className="gw-mono">· {grant.commandPrefix}</span> : null}
                                {grant.allowProactive ? <span>· 可推送</span> : null}
                              </>
                            ) : grant.allowProactive ? (
                              <span>推送：{grant.proactiveScenes.map((s) => SCENE_LABELS[s]).join("/")}</span>
                            ) : (
                              <span>无入站/出站</span>
                            )}
                            {!grant.enabled ? <span>· 已停用</span> : null}
                          </div>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : filteredGrants.length === 0 ? (
        <div className="gw-empty-state">
          <M3eShape className="gw-empty-shape" name="soft-burst">
            <span className="gw-shape-inner">
              <M3eIcon variant="rounded" name="link" />
            </span>
          </M3eShape>
          <M3eHeading variant="title" size="medium" emphasized>
            {grants.length === 0 ? "尚未配置任何可见性规则" : "没有匹配的规则"}
          </M3eHeading>
          <p>
            {grants.length === 0
              ? "点击右上角「配置授权」或切回网状拓扑拖拽连线，即可向 Bot 开放对应 Worker 能力。"
              : "尝试更换搜索条件。"}
          </p>
        </div>
      ) : (
        <div className="gw-card-grid">
          {filteredGrants.map((grant) => {
            const key = `${grant.botId}:${grant.workerId}`;
            const toggling = busyKey === `toggle-grant:${key}`;
            return (
              <M3eCard key={key} variant="outlined" className="gw-entity-card">
                <div className="gw-entity-header">
                  <div className="gw-entity-title-row">
                    <M3eShape className="gw-entity-avatar qq" name="soft-burst">
                      <span className="gw-shape-inner">
                        <M3eIcon variant="rounded" name="hub" filled />
                      </span>
                    </M3eShape>
                    <div className="gw-entity-names">
                      <span className="gw-entity-name gw-mono">
                        {grant.botId}
                        <span className="gw-arrow">↔</span>
                        {grant.workerId}
                      </span>
                      <span className="gw-entity-sub">
                        {MODE_LABELS[grant.inboundMode]} · 优先级 P{grant.priority}
                      </span>
                    </div>
                  </div>

                  <M3eSwitch
                    icons="both"
                    checked={grant.enabled}
                    disabled={toggling}
                    aria-label={`切换授权 ${key} 启用状态`}
                    onChange={(e) => {
                      const checked = (e.currentTarget as unknown as { checked: boolean }).checked;
                      onToggleGrant(grant, checked);
                    }}
                  />
                </div>

                <div className="gw-entity-body">
                  <div className="gw-meta-chips">
                    <M3eChipSet>
                      <M3eChip variant="elevated">{MODE_LABELS[grant.inboundMode]}</M3eChip>
                      {grant.inboundMode !== "disabled" ? (
                        <>
                          {grant.commandPrefix ? <M3eChip>前缀 {grant.commandPrefix}</M3eChip> : null}
                          <M3eChip>{grant.exposeAliases ? "暴露顶层别名" : "仅前缀路由"}</M3eChip>
                          {grant.allowedScenes.map((s) => (
                            <M3eChip key={`in-${s}`}>入站:{SCENE_LABELS[s]}</M3eChip>
                          ))}
                        </>
                      ) : null}
                      {grant.allowProactive ? (
                        grant.proactiveScenes.map((s) => (
                          <M3eChip key={`out-${s}`} variant="elevated">
                            推送:{SCENE_LABELS[s]}
                          </M3eChip>
                        ))
                      ) : (
                        <M3eChip>禁止主动推送</M3eChip>
                      )}
                    </M3eChipSet>
                  </div>
                </div>

                <div className="gw-entity-actions">
                  <M3eButton variant="tonal" size="small" onClick={() => onEditGrant(grant)}>
                    <M3eIcon slot="icon" variant="rounded" name="edit" />
                    编辑规则
                  </M3eButton>
                  <M3eIconButton
                    id={`gw-del-grant-${grant.botId}-${grant.workerId}`}
                    aria-label="移除规则"
                    onClick={() => onDeleteGrant(grant)}
                  >
                    <M3eIcon variant="rounded" name="delete" />
                  </M3eIconButton>
                  <M3eTooltip htmlFor={`gw-del-grant-${grant.botId}-${grant.workerId}`}>移除授权</M3eTooltip>
                </div>
              </M3eCard>
            );
          })}
        </div>
      )}
    </>
  );
}

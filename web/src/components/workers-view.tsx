import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eButtonGroup } from "@m3e/react/button-group";
import { M3eCallout } from "@m3e/react/callout";
import { M3eCard } from "@m3e/react/card";
import { M3eChip, M3eChipSet, M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eExpansionPanel } from "@m3e/react/expansion-panel";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eLinearProgressIndicator } from "@m3e/react/progress-indicator";
import { M3eSearchBar } from "@m3e/react/search";
import { M3eSecret, M3eSecretToggle } from "@m3e/react/secret";
import { M3eShape } from "@m3e/react/shape";
import { M3eSwitch } from "@m3e/react/switch";
import { M3eTooltip } from "@m3e/react/tooltip";
import {
  copyToClipboard,
  SCENE_LABELS,
  type GrantItem,
  type PingResult,
  type WorkerItem,
} from "@/lib/api";

export interface RevealedSecretPayload {
  title: string;
  workerId: string;
  apiToken: string;
  signingSecret?: string;
}

interface WorkersViewProps {
  workers: WorkerItem[];
  grants: GrantItem[];
  busyKey: string | null;
  pingResults: Record<string, PingResult>;
  onAddWorker: () => void;
  onEditWorker: (worker: WorkerItem) => void;
  onToggleWorker: (worker: WorkerItem, enabled: boolean) => void;
  onPingWorker: (worker: WorkerItem) => void;
  onRotateToken: (worker: WorkerItem) => void;
  onDeleteWorker: (worker: WorkerItem) => void;
  revealedSecret: RevealedSecretPayload | null;
  onCloseSecret: () => void;
}

export function WorkersView({
  workers,
  grants,
  busyKey,
  pingResults,
  onAddWorker,
  onEditWorker,
  onToggleWorker,
  onPingWorker,
  onRotateToken,
  onDeleteWorker,
  revealedSecret,
  onCloseSecret,
}: WorkersViewProps) {
  const [kindFilter, setKindFilter] = React.useState<"all" | "interactive" | "push">("all");
  const [query, setQuery] = React.useState("");

  const filteredWorkers = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return workers.filter((w) => {
      if (kindFilter === "interactive" && !w.endpointUrl) return false;
      if (kindFilter === "push" && w.endpointUrl) return false;
      if (!q) return true;
      return (
        w.id.toLowerCase().includes(q) ||
        w.name.toLowerCase().includes(q) ||
        (w.description ?? "").toLowerCase().includes(q) ||
        (w.endpointUrl ?? "").toLowerCase().includes(q)
      );
    });
  }, [workers, kindFilter, query]);

  const envSnippet = React.useMemo(() => {
    if (!revealedSecret) return "";
    const lines = [`BOT_GATEWAY_API_TOKEN=${revealedSecret.apiToken}`];
    if (revealedSecret.signingSecret) {
      lines.push(`BOT_GATEWAY_SIGNING_SECRET=${revealedSecret.signingSecret}`);
    }
    return lines.join("\n");
  }, [revealedSecret]);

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
              placeholder="搜索 Worker 名称、ID、Endpoint…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </M3eSearchBar>

          <M3eFilterChipSet aria-label="按类型筛选 Worker">
            {(["all", "interactive", "push"] as const).map((val) => {
              const label =
                val === "all"
                  ? `全部 (${workers.length})`
                  : val === "interactive"
                    ? `交互式 (${workers.filter((w) => Boolean(w.endpointUrl)).length})`
                    : `仅主动推送 (${workers.filter((w) => !w.endpointUrl).length})`;
              return (
                <M3eFilterChip
                  key={val}
                  selected={kindFilter === val}
                  onChange={(e) => {
                    const el = e.currentTarget as unknown as { selected: boolean };
                    if (el.selected) setKindFilter(val);
                    else if (kindFilter === val) el.selected = true;
                  }}
                >
                  {label}
                </M3eFilterChip>
              );
            })}
          </M3eFilterChipSet>
        </div>

        <M3eButton variant="filled" onClick={onAddWorker}>
          <M3eIcon slot="icon" variant="rounded" name="add" />
          新增 Worker
        </M3eButton>
      </div>

      {workers.length === 0 ? (
        <div className="gw-empty-state">
          <M3eShape className="gw-empty-shape" name="8-leaf-clover">
            <M3eIcon variant="rounded" name="dns" />
          </M3eShape>
          <M3eHeading variant="title" size="large" emphasized>
            尚未注册任何 Worker 能力提供方
          </M3eHeading>
          <p>
            注册任意实现 Protocol v1 的后端子站（Cloudflare Workers、自托管服务或定时推送脚本），通过可见性拓扑按需开放给任意 Bot。
          </p>
          <M3eButton variant="filled" onClick={onAddWorker}>
            <M3eIcon slot="icon" variant="rounded" name="add" />
            注册第一个 Worker
          </M3eButton>
        </div>
      ) : filteredWorkers.length === 0 ? (
        <div className="gw-empty-state">
          <M3eShape className="gw-empty-shape" name="4-leaf-clover">
            <M3eIcon variant="rounded" name="search" />
          </M3eShape>
          <M3eHeading variant="title" size="medium" emphasized>
            没有匹配的 Worker
          </M3eHeading>
          <p>调整搜索词或切换筛选类型重试。</p>
          <M3eButton
            variant="tonal"
            onClick={() => {
              setQuery("");
              setKindFilter("all");
            }}
          >
            重置筛选
          </M3eButton>
        </div>
      ) : (
        <div className="gw-card-grid">
          {filteredWorkers.map((worker) => {
            const pinging = busyKey === `ping:${worker.id}`;
            const rotating = busyKey === `rotate:${worker.id}`;
            const toggling = busyKey === `toggle-worker:${worker.id}`;
            const ping = pingResults[worker.id];
            const workerGrants = grants.filter((g) => g.workerId === worker.id);
            const cmdCount = worker.manifest?.commands.length ?? 0;

            return (
              <M3eCard key={worker.id} variant="outlined" className="gw-entity-card">
                {pinging ? <M3eLinearProgressIndicator mode="indeterminate" /> : null}

                <div className="gw-entity-header">
                  <div className="gw-entity-title-row">
                    <M3eShape className="gw-entity-avatar worker" name="8-leaf-clover">
                      <M3eIcon
                        variant="rounded"
                        name={worker.endpointUrl ? "dns" : "notifications_active"}
                        filled
                      />
                    </M3eShape>
                    <div className="gw-entity-names">
                      <span className="gw-entity-name">{worker.name}</span>
                      <span className="gw-entity-sub gw-mono">{worker.id}</span>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className={`gw-status-pill ${worker.enabled ? "on" : "off"}`}>
                      <span className="gw-dot" />
                      {worker.enabled ? "启用" : "停用"}
                    </span>
                    <M3eSwitch
                      icons="both"
                      checked={worker.enabled}
                      disabled={toggling}
                      aria-label={`切换 Worker ${worker.id} 启用状态`}
                      onChange={(e) => {
                        const checked = (e.currentTarget as unknown as { checked: boolean }).checked;
                        onToggleWorker(worker, checked);
                      }}
                    />
                  </div>
                </div>

                <div className="gw-entity-body">
                  {worker.description ? (
                    <div style={{ fontSize: 13, color: "var(--md-sys-color-on-surface-variant)" }}>
                      {worker.description}
                    </div>
                  ) : null}

                  {worker.endpointUrl ? (
                    <div className="gw-code-pill">
                      <span className="gw-code-pill-text" title={worker.endpointUrl}>
                        {worker.endpointUrl}
                      </span>
                      <M3eIconButton
                        id={`gw-copy-ep-${worker.id}`}
                        aria-label="复制 Endpoint URL"
                        onClick={() => void copyToClipboard(worker.endpointUrl!, `已复制「${worker.id}」Endpoint URL`)}
                      >
                        <M3eIcon variant="rounded" name="content_copy" />
                      </M3eIconButton>
                      <M3eTooltip htmlFor={`gw-copy-ep-${worker.id}`}>复制 Endpoint URL</M3eTooltip>
                    </div>
                  ) : (
                    <div className="gw-meta-chips">
                      <span className="gw-status-pill tertiary">
                        <M3eIcon variant="rounded" name="notifications_active" />
                        纯主动推送模式（无入站 Endpoint）
                      </span>
                    </div>
                  )}

                  <div className="gw-meta-chips">
                    <M3eChipSet>
                      {worker.manifest?.namespace ? (
                        <M3eChip variant="elevated">/{worker.manifest.namespace}</M3eChip>
                      ) : null}
                      <M3eChip>
                        <M3eIcon slot="icon" variant="rounded" name="terminal" />
                        {cmdCount} 条指令
                      </M3eChip>
                      <M3eChip>
                        <M3eIcon slot="icon" variant="rounded" name="hub" />
                        已绑定 {workerGrants.filter((g) => g.enabled).length} 个 Bot
                      </M3eChip>
                    </M3eChipSet>
                  </div>

                  {ping ? (
                    <span className={`gw-status-pill ${ping.ok ? "on" : "error"}`}>
                      <M3eIcon variant="rounded" name={ping.ok ? "check_circle" : "error"} />
                      {ping.text}
                    </span>
                  ) : null}

                  {worker.manifest?.commands.length ? (
                    <M3eExpansionPanel>
                      <span slot="header" style={{ fontSize: 13, fontWeight: 600 }}>
                        Manifest 指令详情（{worker.manifest.commands.length}）
                      </span>
                      <div className="gw-route-list" style={{ paddingTop: 6 }}>
                        {worker.manifest.commands.map((cmd) => (
                          <div key={cmd.name} className="gw-route-item">
                            <div className="gw-route-top">
                              <span className="gw-mono" style={{ fontWeight: 700, fontSize: 12.5 }}>
                                /{cmd.name}
                              </span>
                              <div className="gw-meta-chips">
                                {(cmd.scenes ?? ["c2c", "group"]).map((s) => (
                                  <span key={s} className="gw-status-pill off" style={{ fontSize: 11 }}>
                                    {SCENE_LABELS[s]}
                                  </span>
                                ))}
                              </div>
                            </div>
                            {cmd.description ? (
                              <span style={{ fontSize: 12, color: "var(--md-sys-color-on-surface-variant)" }}>
                                {cmd.description}
                              </span>
                            ) : null}
                            {cmd.aliases?.length ? (
                              <span style={{ fontSize: 11.5, color: "var(--md-sys-color-on-surface-variant)" }}>
                                别名：<code className="gw-mono">{cmd.aliases.join(", ")}</code>
                              </span>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </M3eExpansionPanel>
                  ) : null}
                </div>

                <div className="gw-entity-actions">
                  <M3eButtonGroup size="small">
                    {worker.endpointUrl ? (
                      <M3eButton
                        variant="tonal"
                        loading={pinging}
                        disabled={pinging}
                        onClick={() => onPingWorker(worker)}
                      >
                        <M3eIcon slot="icon" variant="rounded" name="speed" />
                        探测 / 同步
                      </M3eButton>
                    ) : null}
                    <M3eButton
                      variant="outlined"
                      loading={rotating}
                      disabled={rotating}
                      onClick={() => onRotateToken(worker)}
                    >
                      <M3eIcon slot="icon" variant="rounded" name="vpn_key" />
                      轮换 Token
                    </M3eButton>
                  </M3eButtonGroup>

                  <div className="gw-action-row">
                    <M3eIconButton
                      id={`gw-edit-worker-${worker.id}`}
                      aria-label="编辑 Worker"
                      onClick={() => onEditWorker(worker)}
                    >
                      <M3eIcon variant="rounded" name="edit" />
                    </M3eIconButton>
                    <M3eTooltip htmlFor={`gw-edit-worker-${worker.id}`}>编辑</M3eTooltip>

                    <M3eIconButton
                      id={`gw-del-worker-${worker.id}`}
                      aria-label="删除 Worker"
                      onClick={() => onDeleteWorker(worker)}
                    >
                      <M3eIcon variant="rounded" name="delete" />
                    </M3eIconButton>
                    <M3eTooltip htmlFor={`gw-del-worker-${worker.id}`}>删除</M3eTooltip>
                  </div>
                </div>
              </M3eCard>
            );
          })}
        </div>
      )}

      {/* One-time Secret Reveal Dialog using M3eSecret + .env Snippet */}
      <M3eDialog
        className="gw-dialog-wide"
        open={Boolean(revealedSecret)}
        disableClose
        onClosed={onCloseSecret}
      >
        <span slot="header">{revealedSecret?.title}</span>
        {revealedSecret ? (
          <div className="gw-dialog-body">
            <M3eCallout variant="tertiary">
              <M3eIcon slot="icon" variant="rounded" name="security" />
              <span slot="label">凭据仅展示一次</span>
              关闭此弹窗后网关不会再返回明文 API Token，请立即写入目标 Worker 的环境变量中。
            </M3eCallout>

            <div className="gw-secret-card">
              <div className="gw-secret-header">
                <span>BOT_GATEWAY_API_TOKEN（Worker → Gateway Bearer）</span>
                <div className="gw-action-row">
                  <M3eButton variant="text" size="extra-small" toggle selected>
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
              <M3eSecret id="gw-reveal-api-token" className="gw-secret-value" revealed>
                <span slot="placeholder">gw_wrk_••••••••••••••••••••••••••••••••</span>
                <span>{revealedSecret.apiToken}</span>
              </M3eSecret>
            </div>

            {revealedSecret.signingSecret ? (
              <div className="gw-secret-card">
                <div className="gw-secret-header">
                  <span>BOT_GATEWAY_SIGNING_SECRET（Gateway → Worker HMAC）</span>
                  <div className="gw-action-row">
                    <M3eButton variant="text" size="extra-small" toggle selected>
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
                <M3eSecret id="gw-reveal-sign-secret" className="gw-secret-value" revealed>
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
                  onClick={() => void copyToClipboard(envSnippet, "已复制 .env 配置片段")}
                >
                  <M3eIcon slot="icon" variant="rounded" name="content_copy" />
                  一键复制 .env
                </M3eButton>
              </div>
              <pre className="gw-env-pre">{envSnippet}</pre>
            </div>
          </div>
        ) : null}
        <div slot="actions" style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
          <M3eButton variant="filled" onClick={onCloseSecret}>
            <M3eIcon slot="icon" variant="rounded" name="done_all" />
            我已妥善保存
          </M3eButton>
        </div>
      </M3eDialog>
    </>
  );
}

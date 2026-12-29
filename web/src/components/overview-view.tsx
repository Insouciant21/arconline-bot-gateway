import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCallout } from "@m3e/react/callout";
import { M3eCard } from "@m3e/react/card";
import { M3eHeading } from "@m3e/react/heading";
import { M3eIcon } from "@m3e/react/icon";
import { M3eShape } from "@m3e/react/shape";
import type { NavTab } from "@/components/app-shell";
import { GrantsMesh } from "@/components/grants-mesh";
import {
  copyToClipboard,
  type BotItem,
  type GrantItem,
  type WorkerItem,
} from "@/lib/api";

interface OverviewViewProps {
  bots: BotItem[];
  workers: WorkerItem[];
  grants: GrantItem[];
  publicBaseUrl: string | null;
  onSelectTab: (tab: NavTab) => void;
  onAddBot: () => void;
  onAddWorker: () => void;
  onEditGrant: (grant: GrantItem) => void;
  onConnectPair: (botId: string, workerId: string) => void;
}

export function OverviewView({
  bots,
  workers,
  grants,
  publicBaseUrl,
  onSelectTab,
  onAddBot,
  onAddWorker,
  onEditGrant,
  onConnectPair,
}: OverviewViewProps) {
  const enabledBots = bots.filter((b) => b.enabled).length;
  const enabledWorkers = workers.filter((w) => w.enabled).length;
  const activeGrants = grants.filter((g) => g.enabled).length;
  const proactiveGrants = grants.filter((g) => g.enabled && g.allowProactive).length;

  const unboundBots = bots.filter((b) => !grants.some((g) => g.botId === b.id && g.enabled));
  const unboundWorkers = workers.filter((w) => !grants.some((g) => g.workerId === w.id && g.enabled));

  return (
    <>
      {/* Expressive Bento KPI Grid */}
      <section className="gw-bento-kpi" aria-label="核心指标">
        <button type="button" className="gw-kpi-card" onClick={() => onSelectTab("bots")}>
          <div className="gw-kpi-head">
            <span className="gw-kpi-label">BOTS · 入口</span>
            <M3eShape className="gw-kpi-shape primary" name="4-leaf-clover">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="smart_toy" filled />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-value">{bots.length}</div>
          <div className="gw-kpi-meta">
            <span>{enabledBots} 启用</span>
            <span>·</span>
            <span>QQ {bots.filter((b) => b.platform === "qq").length} / TG {bots.filter((b) => b.platform === "telegram").length}</span>
          </div>
        </button>

        <button type="button" className="gw-kpi-card" onClick={() => onSelectTab("workers")}>
          <div className="gw-kpi-head">
            <span className="gw-kpi-label">WORKERS · 节点</span>
            <M3eShape className="gw-kpi-shape secondary" name="9-sided-cookie">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="dns" filled />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-value">{workers.length}</div>
          <div className="gw-kpi-meta">
            <span>{enabledWorkers} 启用</span>
            <span>·</span>
            <span>{workers.filter((w) => Boolean(w.endpointUrl)).length} 交互式</span>
          </div>
        </button>

        <button type="button" className="gw-kpi-card" onClick={() => onSelectTab("grants")}>
          <div className="gw-kpi-head">
            <span className="gw-kpi-label">VISIBILITY · 连线</span>
            <M3eShape className="gw-kpi-shape tertiary" name="soft-burst">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="hub" filled />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-value">{grants.length}</div>
          <div className="gw-kpi-meta">
            <span>{activeGrants} 生效</span>
            <span>·</span>
            <span>{proactiveGrants} 允许推送</span>
          </div>
        </button>

        <button
          type="button"
          className="gw-kpi-card"
          onClick={() => {
            if (publicBaseUrl) void copyToClipboard(publicBaseUrl, "已复制 PUBLIC_BASE_URL");
          }}
        >
          <div className="gw-kpi-head">
            <span className="gw-kpi-label">PUBLIC ORIGIN</span>
            <M3eShape className="gw-kpi-shape surface" name="arch">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="public" />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-value origin" title={publicBaseUrl ?? undefined}>
            {publicBaseUrl || "未配置 PUBLIC_BASE_URL"}
          </div>
          <div className="gw-kpi-meta">
            <span>{publicBaseUrl ? "点击复制网关源站" : "媒体短链与 TG 同步受限"}</span>
          </div>
        </button>
      </section>

      {/* Health Advisories */}
      {!publicBaseUrl ? (
        <M3eCallout variant="error">
          <M3eIcon slot="icon" variant="rounded" name="warning" />
          <span slot="label">未配置 PUBLIC_BASE_URL</span>
          QQ 媒体拉图短链、Telegram 一键 Webhook 同步以及 Cloudflare Access 回跳依赖该环境变量。请在部署配置中填写公网 HTTPS 源站。
        </M3eCallout>
      ) : null}

      {bots.length > 0 && workers.length > 0 && (unboundBots.length > 0 || unboundWorkers.length > 0) ? (
        <M3eCallout variant="secondary">
          <M3eIcon slot="icon" variant="rounded" name="info" />
          <span slot="label">发现尚未建立可见性连线的节点</span>
          当前有 {unboundBots.length} 个 Bot、{unboundWorkers.length} 个 Worker 未配置有效授权（默认彼此不可见）。可在下方网状拓扑中拖拽圆点快速建立连接。
        </M3eCallout>
      ) : null}

      {/* Live Topology Preview + Quick Operations */}
      <section className="gw-overview-grid">
        <M3eCard variant="outlined" style={{ "--m3e-card-container-shape": "28px" } as React.CSSProperties}>
          <div className="gw-entity-header">
            <div style={{ display: "grid", gap: 2 }}>
              <M3eHeading variant="title" size="large" emphasized>
                动态路由拓扑预览
              </M3eHeading>
              <span className="gw-entity-sub">
                实时展示 Bots ↔ Workers 的入站指令流与反向主动推送通道
              </span>
            </div>
            <M3eButton variant="tonal" size="small" onClick={() => onSelectTab("grants")}>
              完整画布
              <M3eIcon slot="trailing-icon" variant="rounded" name="arrow_forward" />
            </M3eButton>
          </div>
          <div style={{ padding: "8px 18px 18px" }}>
            {bots.length > 0 && workers.length > 0 ? (
              <GrantsMesh
                bots={bots}
                workers={workers}
                grants={grants}
                compact
                onEditGrant={onEditGrant}
                onConnectPair={onConnectPair}
              />
            ) : (
              <div className="gw-empty-state" style={{ padding: "36px 20px" }}>
                <M3eShape className="gw-empty-shape" name="soft-burst">
                  <span className="gw-shape-inner">
                    <M3eIcon variant="rounded" name="hub" />
                  </span>
                </M3eShape>
                <M3eHeading variant="title" size="medium" emphasized>
                  拓扑画布准备就绪
                </M3eHeading>
                <p>注册至少一个 Bot 和一个 Worker 后，此处将实时呈现可交互的动态网状连接。</p>
                <div className="gw-action-row">
                  <M3eButton variant="filled" size="small" onClick={onAddBot}>
                    <M3eIcon slot="icon" variant="rounded" name="smart_toy" />
                    新增 Bot
                  </M3eButton>
                  <M3eButton variant="tonal" size="small" onClick={onAddWorker}>
                    <M3eIcon slot="icon" variant="rounded" name="dns" />
                    新增 Worker
                  </M3eButton>
                </div>
              </div>
            )}
          </div>
        </M3eCard>

        <M3eCard variant="filled" style={{ "--m3e-card-container-shape": "28px" } as React.CSSProperties}>
          <div className="gw-entity-header">
            <div style={{ display: "grid", gap: 2 }}>
              <M3eHeading variant="title" size="large" emphasized>
                节点健康与快捷入口
              </M3eHeading>
              <span className="gw-entity-sub">网关接入清单与快速跳转</span>
            </div>
          </div>
          <div className="gw-entity-body" style={{ gap: 14 }}>
            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>QQ Official / Telegram 入口</strong>
                <small>{enabledBots} / {bots.length} 个 Bot 正在监听 Webhook</small>
              </div>
              <M3eButton variant="tonal" size="extra-small" onClick={() => onSelectTab("bots")}>
                管理
              </M3eButton>
            </div>

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>后端 Workers 与 Manifest</strong>
                <small>
                  共汇总 {workers.reduce((sum, w) => sum + (w.manifest?.commands.length ?? 0), 0)} 条已声明指令
                </small>
              </div>
              <M3eButton variant="tonal" size="extra-small" onClick={() => onSelectTab("workers")}>
                管理
              </M3eButton>
            </div>

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>双向可见性规则</strong>
                <small>{activeGrants} 条生效，其中 {proactiveGrants} 条开放主动推送</small>
              </div>
              <M3eButton variant="tonal" size="extra-small" onClick={() => onSelectTab("grants")}>
                编排
              </M3eButton>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, paddingTop: 6 }}>
              <M3eButton variant="filled" size="small" onClick={onAddBot}>
                <M3eIcon slot="icon" variant="rounded" name="add" />
                新增 Bot
              </M3eButton>
              <M3eButton variant="outlined" size="small" onClick={onAddWorker}>
                <M3eIcon slot="icon" variant="rounded" name="add" />
                新增 Worker
              </M3eButton>
            </div>
          </div>
        </M3eCard>
      </section>
    </>
  );
}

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
  onOpenMesh: () => void;
  onSelectTab: (tab: NavTab) => void;
  onAddBot: () => void;
  onAddWorker: () => void;
  onEditGrant: (grant: GrantItem) => void;
  onConnectPair: (botId: string, workerId: string) => void;
}

export const OverviewView = React.memo(function OverviewView({
  bots,
  workers,
  grants,
  publicBaseUrl,
  onOpenMesh,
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

  const parsedOrigin = React.useMemo(() => {
    if (!publicBaseUrl) return null;
    try {
      const u = new URL(publicBaseUrl);
      const pathSuffix = u.pathname && u.pathname !== "/" ? u.pathname : "";
      return {
        scheme: u.protocol.replace(":", "").toUpperCase(),
        host: `${u.host}${pathSuffix}`,
      };
    } catch {
      return { scheme: "ORIGIN", host: publicBaseUrl };
    }
  }, [publicBaseUrl]);

  return (
    <>
      {/* Expressive Bento KPI Grid */}
      <section className="gw-bento-kpi" aria-label="核心指标">
        <button type="button" className="gw-kpi-card" onClick={() => onSelectTab("bots")}>
          <div className="gw-kpi-top">
            <span className="gw-kpi-label">BOTS</span>
            <M3eIcon className="gw-kpi-cue" variant="rounded" name="chevron_right" />
          </div>
          <div className="gw-kpi-main">
            <div className="gw-kpi-value">{bots.length}</div>
            <M3eShape className="gw-kpi-shape primary" name="4-leaf-clover">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="smart_toy" filled />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-meta">
            <span className={`gw-kpi-badge ${enabledBots > 0 ? "on" : "off"}`}>{enabledBots} 启用</span>
            <span>QQ {bots.filter((b) => b.platform === "qq").length} · TG {bots.filter((b) => b.platform === "telegram").length}</span>
          </div>
        </button>

        <button type="button" className="gw-kpi-card" onClick={() => onSelectTab("workers")}>
          <div className="gw-kpi-top">
            <span className="gw-kpi-label">WORKERS</span>
            <M3eIcon className="gw-kpi-cue" variant="rounded" name="chevron_right" />
          </div>
          <div className="gw-kpi-main">
            <div className="gw-kpi-value">{workers.length}</div>
            <M3eShape className="gw-kpi-shape secondary" name="9-sided-cookie">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="dns" filled />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-meta">
            <span className={`gw-kpi-badge ${enabledWorkers > 0 ? "on" : "off"}`}>{enabledWorkers} 启用</span>
            <span>{workers.filter((w) => Boolean(w.endpointUrl)).length} 交互式</span>
          </div>
        </button>

        <button type="button" className="gw-kpi-card" onClick={() => onSelectTab("grants")}>
          <div className="gw-kpi-top">
            <span className="gw-kpi-label">GRANTS</span>
            <M3eIcon className="gw-kpi-cue" variant="rounded" name="chevron_right" />
          </div>
          <div className="gw-kpi-main">
            <div className="gw-kpi-value">{grants.length}</div>
            <M3eShape className="gw-kpi-shape tertiary" name="soft-burst">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="hub" filled />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-meta">
            <span className={`gw-kpi-badge ${activeGrants > 0 ? "on" : "off"}`}>{activeGrants} 生效</span>
            <span>{proactiveGrants} 可推送</span>
          </div>
        </button>

        <button
          type="button"
          className="gw-kpi-card gw-kpi-card-origin"
          onClick={() => {
            if (publicBaseUrl) void copyToClipboard(publicBaseUrl, "已复制 PUBLIC_BASE_URL");
          }}
        >
          <div className="gw-kpi-top">
            <span className="gw-kpi-label">PUBLIC ORIGIN</span>
            <M3eIcon className="gw-kpi-cue" variant="rounded" name="content_copy" />
          </div>
          <div className="gw-kpi-main">
            <div className="gw-kpi-origin-host" title={publicBaseUrl ?? undefined}>
              {parsedOrigin ? parsedOrigin.host : "未配置"}
            </div>
            <M3eShape className="gw-kpi-shape origin" name="arch">
              <span className="gw-shape-inner">
                <M3eIcon variant="rounded" name="public" />
              </span>
            </M3eShape>
          </div>
          <div className="gw-kpi-meta">
            {parsedOrigin ? (
              <>
                <span className="gw-kpi-badge on">{parsedOrigin.scheme}</span>
                <span>点击复制</span>
              </>
            ) : (
              <span className="gw-kpi-badge warn">待配置</span>
            )}
          </div>
        </button>
      </section>

      {/* Health Advisories */}
      {!publicBaseUrl ? (
        <M3eCallout variant="error">
          <M3eIcon slot="icon" variant="rounded" name="warning" />
          <span slot="label">未配置 PUBLIC_BASE_URL</span>
          请配置公网 HTTPS 源站以启用媒体短链、TG Webhook 同步与 Access 回跳。
        </M3eCallout>
      ) : null}

      {bots.length > 0 && workers.length > 0 && (unboundBots.length > 0 || unboundWorkers.length > 0) ? (
        <M3eCallout variant="secondary">
          <M3eIcon slot="icon" variant="rounded" name="info" />
          <span slot="label">存在未授权节点</span>
          {unboundBots.length} 个 Bot、{unboundWorkers.length} 个 Worker 尚未建立可见性连线。
        </M3eCallout>
      ) : null}

      {/* Live Topology Preview + Quick Operations */}
      <section className="gw-overview-grid">
        <M3eCard variant="outlined" style={{ "--m3e-card-container-shape": "28px" } as React.CSSProperties}>
          <div className="gw-entity-header" style={{ alignItems: "center" }}>
            <M3eHeading variant="title" size="large" emphasized>
              路由拓扑
            </M3eHeading>
            <M3eButton variant="tonal" size="small" onClick={onOpenMesh}>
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
                  暂无拓扑连线
                </M3eHeading>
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
            <M3eHeading variant="title" size="large" emphasized>
              快捷入口
            </M3eHeading>
          </div>
          <div className="gw-entity-body" style={{ gap: 14 }}>
            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>Bots</strong>
                <small>{enabledBots} / {bots.length} 个启用</small>
              </div>
              <M3eButton variant="tonal" size="extra-small" onClick={() => onSelectTab("bots")}>
                管理
              </M3eButton>
            </div>

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>Workers</strong>
                <small>
                  {workers.reduce((sum, w) => sum + (w.manifest?.commands.length ?? 0), 0)} 条已声明指令
                </small>
              </div>
              <M3eButton variant="tonal" size="extra-small" onClick={() => onSelectTab("workers")}>
                管理
              </M3eButton>
            </div>

            <div className="gw-switch-row">
              <div className="gw-switch-text">
                <strong>可见性规则</strong>
                <small>{activeGrants} 条生效 · {proactiveGrants} 条可推送</small>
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
});

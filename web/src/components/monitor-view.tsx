import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eDropdown } from "@m3e/react/dropdown";
import { M3eOption } from "@m3e/react/option";
import { M3eTextField } from "@m3e/react/text-field";
import { apiFetch, copyToClipboard, PLATFORM_LABELS, SCENE_LABELS, type BotItem, type WorkerItem } from "@/lib/api";
import type { RequestKind, RequestMonitorSnapshot, RequestRecord } from "@/lib/request-types";
import { buildSpanTree, formatDuration, groupCollapsibleStages, type SpanNode } from "@/lib/trace-tree";

const KIND_LABELS: Record<string, string> = {
  incoming: "网关入口", routing: "消息路由", worker: "调用 Worker", platform: "平台投递", stage: "执行阶段",
};
const OUTCOMES: Record<RequestRecord["outcome"], [label: string, style: string]> = {
  running: ["进行中", "primary"], ok: ["完成", "on"], error: ["失败", "error"], skipped: ["已跳过", "off"],
  fallback: ["已降级", "warn"], partial: ["部分完成", "warn"], interrupted: ["已中断", "warn"],
};
const REASONS: Record<string, string> = {
  WEBHOOK_ACCEPTED: "已接收消息",
  WEBHOOK_ACK_ONLY: "平台校验或无需分发的事件",
  WEBHOOK_DUPLICATE: "重复事件已跳过",
  WEBHOOK_AUTH_FAILED: "Webhook 签名或密钥校验失败",
  WEBHOOK_INVALID_PAYLOAD: "Webhook 格式无效",
  WEBHOOK_UNSUPPORTED_PLATFORM: "平台未接入",
  BOT_UNAVAILABLE: "Bot 不存在、停用或平台不匹配",
  BOT_NOT_FOUND: "Bot 不存在或已停用",
  ROUTE_BOT_HELP: "网关直接回复指令列表",
  ROUTE_WORKER_HELP: "网关直接回复 Worker 指令帮助",
  ROUTE_NO_WORKER: "当前场景没有可接收的 Worker",
  ROUTE_EVENT: "命中事件接收方",
  ROUTE_SCENE_BLOCKED: "指令在当前场景禁用",
  ROUTE_ALIAS_DISABLED: "该别名只支持通过指令前缀调用",
  ROUTE_START_LINK: "命中 Telegram 深链接",
  ROUTE_PREFIX: "命中指令前缀",
  ROUTE_ALIAS: "命中指令别名",
  ROUTE_DEFAULT: "命中默认 Worker",
  ROUTE_EXCLUSIVE: "命中独占 Worker",
  ROUTE_GRANT_CHANGED: "投递前授权或场景发生变化",
  ROUTE_DELIVERY_FAILED: "路由处理失败，详见后续调用",
  WORKER_ENDPOINT_MISSING: "Worker 未配置接收地址",
  WORKER_TIMEOUT: "Worker 响应超时",
  WORKER_NETWORK_ERROR: "连接 Worker 失败",
  WORKER_HTTP_ERROR: "Worker 返回 HTTP 错误",
  WORKER_PROTOCOL_ERROR: "Worker 响应不符合协议",
  WORKER_REPLIED: "Worker 返回同步回复",
  WORKER_DEFERRED: "Worker 接收后异步处理",
  WORKER_IGNORED: "Worker 忽略事件",
  UNAUTHORIZED: "Worker 认证未通过",
  FORBIDDEN: "当前 Worker 无权执行操作",
  GRANT_REVOKED: "Worker 授权已撤销",
  SCENE_FORBIDDEN: "授权未覆盖当前场景",
  REPLY_LIMIT_EXCEEDED: "回复次数超过额度",
  INVALID_REPLY_TOKEN: "回复令牌无效或已过期",
  IDEMPOTENCY_HIT: "复用已有投递结果",
  IDEMPOTENCY_REPLAY_ERROR: "复用已有投递错误",
  IDEMPOTENCY_CONFLICT: "幂等键对应的请求内容不同",
  INVALID_JSON: "请求不是有效 JSON",
  INVALID_MESSAGE: "消息字段无效",
  INVALID_ACTION: "平台操作字段无效",
  STREAM_CONFLICT: "流式回复分片或状态不匹配",
  QQ_WS_READY: "QQ WebSocket 已连接",
  QQ_WS_RESUMED: "QQ WebSocket 已恢复会话",
  QQ_WS_CONNECT_FAILED: "QQ WebSocket 连接失败",
  INVALID_PAYLOAD: "请求字段无效",
  DELIVERY_REJECTED: "投递已被拒绝",
  DELIVERY_RETRYABLE: "投递被拒绝，可以重试",
  DELIVERY_UNKNOWN: "平台送达状态未知",
  MEDIA_TOKEN_INVALID: "媒体链接无效或已过期",
  MEDIA_NOT_FOUND: "媒体已过期或已从缓存移除",
  MEDIA_TOO_LARGE: "媒体超出体积限制",
  UNSUPPORTED_MEDIA_TYPE: "媒体类型不受支持",
  GATEWAY_DRAINING: "网关正在关闭",
  GATEWAY_INTERNAL_ERROR: "网关内部错误",
  GATEWAY_RESTARTED: "网关重启时操作仍在进行",
};
const time = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const initialFilters = { hours: "24", kind: "", platform: "", botId: "", workerId: "", outcome: "", operation: "" };
const KIND_ORDER: RequestKind[] = ["incoming", "routing", "worker", "platform"];
const STAGE_LABELS: Record<string, string> = {
  session_lock: "会话锁等待",
  transfer_wait: "传输并发等待",
  reply_state: "回复状态读写",
  idempotent_wait: "幂等请求等待",
  resolve_target: "目标解析",
  read_body: "读取请求体",
  open_media: "读取本地缓存",
  direct_url: "QQ 拉外链 URL",
  gateway_url: "QQ 回拉网关 URL",
  base64: "base64 直传",
  download_external: "网关下载外链",
  chunked_upload: "分片上传总耗时",
  hash_media: "文件哈希计算",
  upload_prepare: "上传 prepare",
  upload_parts: "上传分片（墙钟）",
  upload_part_finish: "分片完成确认（累计）",
  cos_put: "COS 分片 PUT（累计）",
  upload_merge: "合并分片",
  send_message: "发送 /messages",
  token_fetch: "获取 QQ Token",
  retry_wait: "重试退避等待",
  worker_http: "Worker HTTP 往返",
  open_file: "获取平台文件流",
};

function formatBytes(value: number): string {
  if (value >= 1 << 20) return `${(value / (1 << 20)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function stageLabel(key: string): string {
  if (key.startsWith("tg_")) return `Telegram ${key.slice(3)}`;
  return STAGE_LABELS[key] ?? key;
}

function spanName(record: RequestRecord): string {
  if (record.kind === "stage") return stageLabel(record.operation);
  return `${KIND_LABELS[record.kind] ?? record.kind} · ${record.operation}`;
}

function topStage(record: RequestRecord): string {
  const entries = Object.entries(record.timings ?? {}).sort((a, b) => b[1] - a[1]);
  return entries.length ? `${stageLabel(entries[0][0])} ${formatDuration(entries[0][1])}` : "";
}

// M3E treats an empty option value as an empty selection and hides its label, so "all" needs a sentinel.
const ALL_FILTER_VALUE = "*";

function fieldValue(event: Event): string {
  return (event.currentTarget as unknown as { value: string }).value;
}

function RecordTime({ value }: { value: number }) {
  const iso = new Date(value).toISOString();
  return <time dateTime={iso} title={iso}>{time.format(value)}</time>;
}

function RecordStatus({ record }: { record: RequestRecord }) {
  const [label, style] = OUTCOMES[record.outcome] ?? [record.outcome, "off"];
  return <>
    <span className={`gw-status-pill ${style}`}>{label}</span>
    {record.httpStatus !== null && <span>{record.kind === "platform" ? "平台状态" : "HTTP"} {record.httpStatus}</span>}
    {record.code && <span title={record.code}>{REASONS[record.code] ?? record.code}</span>}
    {record.platformCode !== undefined && <span>平台错误码 {record.platformCode}</span>}
  </>;
}

function RecordTarget({ record }: { record: RequestRecord }) {
  return <>
    {record.botId && <span>{record.platform ? PLATFORM_LABELS[record.platform] : "Bot"} · {record.botId}</span>}
    {record.workerId && <span>Worker · {record.workerId}</span>}
    {record.scene && <span>{SCENE_LABELS[record.scene]}</span>}
    {!record.botId && !record.workerId && !record.scene && "—"}
  </>;
}

const KIND_BAR_CLASS: Record<string, string> = {
  incoming: "incoming", routing: "routing", worker: "worker", platform: "platform", stage: "stage",
};

function formatAxisTick(ms: number): string {
  if (ms >= 10_000) return `${Math.round(ms / 1000)}s`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
  return `${Number(ms.toFixed(2))}ms`;
}

function shortSpanId(id: string): string {
  return id.length > 13 ? `${id.slice(0, 13)}…` : id;
}

const KIND_PILL_LABELS: Record<string, string> = {
  incoming: "入口", routing: "路由", worker: "Worker", platform: "平台", stage: "阶段",
};

const COMPACT_MONITOR_QUERY = "(max-width: 720px)";

function subscribeToMonitorWidth(onChange: () => void) {
  const media = window.matchMedia(COMPACT_MONITOR_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function isCompactMonitor() {
  return window.matchMedia(COMPACT_MONITOR_QUERY).matches;
}

function SpanTreeWaterfall({ snapshot, compact }: { snapshot: RequestMonitorSnapshot; compact: boolean }) {
  const records = snapshot.records;
  const { roots, orphans, byId } = React.useMemo(() => buildSpanTree(records), [records]);
  const [collapsed, setCollapsed] = React.useState<Set<string>>(new Set());
  const [expandStagesByDefault, setExpandStagesByDefault] = React.useState(false);
  const [stageOverrides, setStageOverrides] = React.useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = React.useState<string | null>();
  const [showTimingSummary, setShowTimingSummary] = React.useState(false);
  const detailId = React.useId();
  const errors = React.useMemo(() => records.filter((r) => r.outcome === "error"), [records]);
  const stageGroups = React.useMemo(() => groupCollapsibleStages(compact ? roots : []), [compact, roots]);
  const foldedStageGroups = React.useMemo(
    () => new Map([...stageGroups].filter(([id]) => expandStagesByDefault === stageOverrides.has(id))),
    [stageGroups, expandStagesByDefault, stageOverrides],
  );

  const { traceStart, traceEnd } = React.useMemo(() => {
    if (!records.length) return { traceStart: 0, traceEnd: 1 };
    const start = Math.min(...records.map((r) => r.startedAt));
    const end = Math.max(...records.map((r) => r.startedAt + (r.durationMs ?? 0)));
    return { traceStart: start, traceEnd: Math.max(end, start + 1) };
  }, [records]);
  const spanMs = Math.max(traceEnd - traceStart, 1);

  // The next poll can turn a selected running stage into a collapsible stage.
  const selectedPath = React.useMemo(() => {
    const path = new Set<string>();
    let id = compact ? selectedId : undefined;
    while (id && !path.has(id)) {
      path.add(id);
      id = byId.get(id)?.parentId;
    }
    return path;
  }, [byId, compact, selectedId]);

  const flatRows = React.useMemo(() => {
    const out: SpanNode[] = [];
    const walk = (nodes: SpanNode[]) => {
      for (const node of nodes) {
        out.push(node);
        if (!compact && collapsed.has(node.record.id)) continue;
        const folded = foldedStageGroups.get(node.record.id);
        walk(folded ? node.children.filter((child) => !folded.has(child.record.id) || selectedPath.has(child.record.id)) : node.children);
      }
    };
    walk(roots);
    return out;
  }, [roots, compact, collapsed, foldedStageGroups, selectedPath]);

  React.useEffect(() => {
    if (selectedId === null || (selectedId && byId.has(selectedId))) return;
    const pool = errors.length || compact ? errors : records;
    const slowest = [...pool].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))[0];
    if (slowest) setSelectedId(slowest.id);
  }, [byId, compact, errors, records, selectedId]);

  const selected = selectedId ? byId.get(selectedId) : undefined;
  const ticks = compact ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1];
  const selectedDetail = selected && <SpanDetail
    id={detailId} selected={selected} compact={compact} offsetMs={selected.startedAt - traceStart}
    showTimingSummary={compact || showTimingSummary}
    onSelectParent={selected.parentId && byId.has(selected.parentId) ? (id) => {
      setSelectedId(id);
      if (compact) document.getElementById(`${detailId}-${id}`)?.focus();
    } : undefined}
  />;

  const containsSelection = (stages: Set<string>) => [...stages].some((id) => selectedPath.has(id));
  const toggleNode = (id: string) => {
    const group = stageGroups.get(id);
    if (group && !foldedStageGroups.has(id) && containsSelection(group)) setSelectedId(null);
    const update = compact ? setStageOverrides : setCollapsed;
    update((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const expandAll = () => setCollapsed(new Set());
  const collapseStages = () => {
    setCollapsed(new Set(records.filter((r) => r.kind !== "stage" && r.durationMs !== null).map((r) => r.id)));
  };
  const toggleAllStages = () => {
    const expand = foldedStageGroups.size > 0;
    if (!expand && [...stageGroups.values()].some(containsSelection)) setSelectedId(null);
    setExpandStagesByDefault(expand);
    setStageOverrides(new Set());
  };

  return <div className={`gw-trace-waterfall${compact ? " compact" : ""}`}>
    {compact ? <div className="gw-trace-toolbar">
      <div>
        <strong className="gw-trace-title">完整链路</strong>
        <div className="gw-entity-sub gw-trace-summary">
          <strong>{formatDuration(spanMs)}</strong> · {records.length} 个 Span
          {errors.length > 0 && <span className="gw-trace-error-count"> · {errors.length} 个失败</span>}
        </div>
        {orphans > 0 && <small className="gw-entity-sub">含 {orphans} 个跨进程入口</small>}
      </div>
      {stageGroups.size > 0 && <M3eButton variant="outlined" size="small" onClick={toggleAllStages}>
        {foldedStageGroups.size > 0 ? "展开全部" : "收起细节"}
      </M3eButton>}
    </div> : <>
      <div className="gw-trace-toolbar">
        <div className="gw-trace-legend">
          {(["incoming", "routing", "worker", "platform", "stage"] as const).map((kind) => (
            <span key={kind} className="gw-trace-legend-item">
              <i className={`gw-trace-dot ${kind}`} />{KIND_PILL_LABELS[kind]}
            </span>
          ))}
        </div>
        <div className="gw-trace-actions">
          <M3eButton variant="text" size="small" onClick={expandAll}>展开全部</M3eButton>
          <M3eButton variant="text" size="small" onClick={collapseStages}>收起细分子步骤</M3eButton>
          <M3eButton variant="text" size="small" onClick={() => setShowTimingSummary((v) => !v)}>
            {showTimingSummary ? "隐藏累计耗时" : "显示顶层累计耗时"}
          </M3eButton>
        </div>
      </div>
      <p className="gw-entity-sub gw-monitor-legend">
        横条按真实起止时间在全链路时间轴上的位置绘制，可直接看出串行/并行重叠；点击任意行查看属性、事件与上游 Trace 关联。
        {orphans > 0 && <strong>（有 {orphans} 个跨进程入口，其父节点位于更早的关联记录中）</strong>}
      </p>
    </>}
    <div className="gw-waterfall-grid">
      <div className="gw-waterfall-head">
        {!compact && <span>Span 名称</span>}
        <div className="gw-waterfall-axis" aria-hidden="true">
          {ticks.map((ratio) => (
            <span key={ratio} className="gw-waterfall-tick" style={{ left: `${ratio * 100}%` }}>{formatAxisTick(spanMs * ratio)}</span>
          ))}
        </div>
        {!compact && <span className="gw-waterfall-head-dur">耗时</span>}
      </div>
      <div role="list" aria-label="请求链路时间线">
        {flatRows.map((node) => {
          const r = node.record;
          const offsetMs = r.startedAt - traceStart;
          const duration = r.durationMs ?? Math.max(0, traceEnd - r.startedAt);
          const leftPct = Math.max(0, Math.min(100, (offsetMs / spanMs) * 100));
          const widthPct = r.durationMs === null
            ? Math.max(0.4, 100 - leftPct)
            : Math.max(0.6, Math.min(100 - leftPct, (duration / spanMs) * 100));
          const canToggle = compact ? stageGroups.has(r.id) : node.children.length > 0;
          const isCollapsed = compact ? foldedStageGroups.has(r.id) : collapsed.has(r.id);
          const isSelected = selectedId === r.id;
          const warn = r.outcome === "fallback" || r.outcome === "partial" || r.outcome === "interrupted";
          const barTone = r.outcome === "error" ? "error"
            : warn ? "warn"
            : r.mediaPath === "cache" ? "cache" : KIND_BAR_CLASS[r.kind] ?? "stage";
          const tag = r.outcome === "error" || warn ? OUTCOMES[r.outcome][0] : r.kind === "platform" ? "投递" : KIND_PILL_LABELS[r.kind];
          const meta = compact && r.kind !== "stage" && [r.workerId, r.platform && PLATFORM_LABELS[r.platform], r.botId,
            r.scene && SCENE_LABELS[r.scene], r.retries ? `重试 ${r.retries} 次` : undefined].filter(Boolean).join(" · ");
          const indent = compact ? (node.depth > 0 ? 10 + Math.min(node.depth, 4) * 8 : canToggle ? 16 : 0) : Math.min(node.depth * 16, 96);
          return <div className="gw-waterfall-item" role="listitem" key={r.id}>
            <div
              className={`gw-waterfall-row${isSelected ? " selected" : ""}`}
              onClick={() => setSelectedId(compact && isSelected ? null : r.id)}
            >
              <div className="gw-waterfall-label" style={{ "--gw-span-indent": `${indent}px` } as React.CSSProperties}>
                {canToggle ? (
                  <button type="button" className="gw-waterfall-toggle" aria-expanded={!isCollapsed}
                    aria-label={`${isCollapsed ? "展开" : "收起"}${compact ? "细分步骤" : "子 Span"}：${r.operation}`}
                    onClick={(e) => { e.stopPropagation(); toggleNode(r.id); }}>
                    {isCollapsed ? "▸" : "▾"}
                  </button>
                ) : !compact && <span className="gw-waterfall-toggle-placeholder" />}
                {!compact && <i className={`gw-trace-dot ${barTone}`} />}
                <button type="button" id={`${detailId}-${r.id}`} className="gw-waterfall-name" title={r.operation}
                  aria-expanded={compact ? isSelected : undefined} aria-pressed={compact ? undefined : isSelected}
                  aria-controls={isSelected ? detailId : undefined}>
                  {compact ? <>
                    <span className="gw-waterfall-title">
                      <small className={`gw-waterfall-kind-tag ${barTone}`}>{tag}</small>
                      <span className={r.kind === "stage" ? undefined : "gw-waterfall-operation"}>{r.kind === "stage" ? stageLabel(r.operation) : r.operation}</span>
                    </span>
                    {meta && <small className="gw-entity-sub">{meta}</small>}
                  </> : spanName(r)}
                </button>
                {!compact && r.kind === "stage" && <small className="gw-waterfall-kind-tag">阶段</small>}
              </div>
              <div className="gw-waterfall-track" aria-hidden="true">
                <div className={`gw-waterfall-bar ${barTone} ${r.durationMs === null ? "running" : ""}`}
                  style={{ left: `min(${leftPct}%, calc(100% - 3px))`, width: `${widthPct}%` }}
                  title={`${spanName(r)}\n偏移 +${Math.round(offsetMs)} ms，耗时 ${formatDuration(duration)}`} />
              </div>
              <span className="gw-waterfall-duration">{r.durationMs === null ? "进行中" : formatDuration(r.durationMs)}</span>
            </div>
            {compact && isSelected && selectedDetail}
          </div>;
        })}
      </div>
    </div>
    {!compact && selectedDetail}
  </div>;
}

function SpanDetail({ id, selected, compact, offsetMs, showTimingSummary, onSelectParent }: {
  id: string;
  selected: RequestRecord;
  compact: boolean;
  offsetMs: number;
  showTimingSummary: boolean;
  onSelectParent?: (id: string) => void;
}) {
  const { parentId } = selected;
  const status = <div className="gw-span-status-line"><RecordStatus record={selected} /></div>;
  return (
    <section id={id} className={`gw-span-detail${selected.outcome === "error" ? " error" : ""}`} aria-label="Span 详情">
      <div className="gw-span-detail-head">
        {status}
        <strong className="gw-span-detail-title">{spanName(selected)}</strong>
        <span className="gw-span-detail-timing">{compact ? `相对起点 +${formatDuration(offsetMs)}` : <RecordTime value={selected.startedAt} />} · 耗时 {selected.durationMs === null ? "进行中" : formatDuration(selected.durationMs)}</span>
      </div>
      <div className="gw-span-detail-grid">
        <div><small>Span ID</small><code title={selected.id}>{shortSpanId(selected.id)}</code></div>
        {parentId && <div><small>父 Span</small>
          {onSelectParent ? <button type="button" className="gw-monitor-trace gw-span-id-link" title={parentId} onClick={() => onSelectParent(parentId)}>
            {shortSpanId(parentId)}
          </button> : <code title={parentId}>{shortSpanId(parentId)}</code>}
        </div>}
        {selected.platformTraceId && <div><small>QQ 平台 Trace ID</small>
          <span><code>{selected.platformTraceId}</code> <M3eButton variant="text" size="small" onClick={() => void copyToClipboard(selected.platformTraceId!)}>复制</M3eButton></span>
        </div>}
        {selected.mediaPath && <div><small>投递路径</small><span>{{ cache: "缓存命中", cache_refresh: "缓存过期后重传", chunked: "分片上传", gateway_url: "网关 URL 拉取", base64: "base64 直传", direct_url: "外链直拉" }[selected.mediaPath] ?? selected.mediaPath}</span></div>}
        {selected.uploadParts !== undefined && <div><small>分片</small><span>{selected.uploadParts} 片 · 并发 {selected.uploadConcurrency}</span></div>}
        {selected.mediaBytes !== undefined && selected.mediaBytes > 0 && <div><small>文件大小</small><span>{formatBytes(selected.mediaBytes)}（{selected.mediaType ?? "未知类型"}）</span></div>}
        {!!selected.retries && <div><small>重试次数</small><span>{selected.retries} 次</span></div>}
      </div>
      {selected.mediaFallback && <p className="gw-entity-sub gw-span-fallback">降级原因：<code>{selected.mediaFallback}</code></p>}

      {selected.attributes && Object.keys(selected.attributes).length > 0 && <details className="gw-span-section" open={!compact}>
        <summary>属性（{Object.keys(selected.attributes).length}）</summary>
        <dl className="gw-span-kv">{Object.entries(selected.attributes).map(([k, v]) => (
          <div key={k}><dt><code>{k}</code></dt><dd>{String(v)}</dd></div>
        ))}</dl>
      </details>}

      {selected.events && selected.events.length > 0 && <details className="gw-span-section" open={!compact}>
        <summary>事件时间线（{selected.events.length}）</summary>
        <ol className="gw-span-events">{selected.events.map((ev, i) => (
          <li key={i}>
            <code>+{ev.offsetMs.toFixed(1)} ms</code> <strong>{ev.name}</strong>
            {ev.attributes && Object.keys(ev.attributes).length > 0 &&
              <span className="gw-entity-sub"> · {Object.entries(ev.attributes).map(([k, v]) => `${k}=${String(v)}`).join("，")}</span>}
          </li>
        ))}</ol>
      </details>}

      {selected.links && selected.links.length > 0 && <details className="gw-span-section">
        <summary>跨 trace 关联链接（{selected.links.length}）</summary>
        <ul className="gw-span-links">{selected.links.map((link, i) => (
          <li key={i}><code>trace={link.traceId}</code>{link.spanId ? <span> span={link.spanId}</span> : null}</li>
        ))}</ul>
      </details>}

      {showTimingSummary && selected.timings && Object.keys(selected.timings).length > 0 && <details className="gw-span-section" open={!compact}>
        <summary title="含并发累加，不代表墙钟相加">累计阶段耗时</summary>
        <div className="gw-monitor-stages">
          {Object.entries(selected.timings).sort((a, b) => b[1] - a[1]).map(([key, value]) => (
            <span key={key} className="gw-monitor-stage">{stageLabel(key)} <strong>{formatDuration(value)}</strong></span>
          ))}
        </div>
      </details>}
    </section>
  );
}

function TraceListTable({ snapshot, onOpen }: { snapshot: RequestMonitorSnapshot; onOpen: (rootId: string) => void }) {
  const traces = snapshot.traces ?? [];
  if (!traces.length) return null;
  return <div className="gw-monitor-scroll" tabIndex={0} aria-label="Trace 链路列表">
    <table className="gw-monitor-table gw-traces-table">
      <thead><tr><th>开始时间</th><th>根 Span</th><th>Bot / Worker</th><th>Span 数</th><th>结果</th><th>链路总耗时</th><th>Trace ID</th></tr></thead>
      <tbody>{traces.map((item) => <tr key={item.traceId}>
        <td><RecordTime value={item.startedAt} /></td>
        <td><strong>{item.rootOperation || "(根节点未保留)"}</strong>
          {(item.botId || item.platform) && <span className="gw-entity-sub">{[item.platform ? (PLATFORM_LABELS as Record<string, string>)[item.platform] ?? item.platform : "", item.botId].filter(Boolean).join(" · ")}</span>}
        </td>
        <td>{item.workerId ? <span>Worker · {item.workerId}</span> : <span className="gw-entity-sub">—</span>}</td>
        <td><span className="gw-trace-span-count">{item.spanCount}</span></td>
        <td>
          {item.errorCount > 0 ? <span className="gw-status-pill error">{item.errorCount} 个错误</span>
            : item.hasFallback ? <span className="gw-status-pill warn">有降级</span>
            : <span className="gw-status-pill on">正常</span>}
        </td>
        <td><strong>{formatDuration(item.durationMs)}</strong></td>
        <td><button type="button" className="gw-monitor-trace" title={`查看完整链路 ${item.traceId}`}
          aria-label={`查看链路 ${item.traceId}`} onClick={() => onOpen(item.rootId)}>
          {item.traceId.slice(0, 8)}…
        </button></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function MonitorView({ bots, workers }: { bots: BotItem[]; workers: WorkerItem[] }) {
  const compact = React.useSyncExternalStore(subscribeToMonitorWidth, isCompactMonitor, () => false);
  const [viewMode, setViewMode] = React.useState<"traces" | "spans">("traces");
  const [hidePings, setHidePings] = React.useState(true);
  const [filters, setFilters] = React.useState(initialFilters);
  const [requestId, setRequestId] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [cursors, setCursors] = React.useState<string[]>([]);
  const [refresh, setRefresh] = React.useState(0);
  const [data, setData] = React.useState<{ url: string; snapshot: RequestMonitorSnapshot }>();
  const [error, setError] = React.useState<{ url: string; message: string }>();
  const query = new URLSearchParams();
  if (requestId) query.set("requestId", requestId);
  else {
    for (const [key, value] of Object.entries(filters)) {
      if (!value) continue;
      if (viewMode === "traces" && key === "kind") continue; // trace summary groups whole traces, not single kind filters
      query.set(key, value);
    }
    if (viewMode === "traces") {
      query.set("view", "traces");
      if (!hidePings) query.set("includePings", "1");
    } else if (hidePings) query.set("hidePings", "1");
  }
  const cursor = cursors.at(-1);
  if (cursor) query.set("cursor", cursor);
  const url = `/admin/requests?${query}`;
  const snapshot = data?.url === url ? data.snapshot : undefined;
  const message = error?.url === url ? error.message : undefined;

  React.useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (!document.hidden || cursor) {
          const result = await apiFetch<RequestMonitorSnapshot>(url, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!Array.isArray(result?.records)) throw new Error("请求记录响应不完整");
          setData({ url, snapshot: result });
          setError(undefined);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError({ url, message: err instanceof Error ? err.message : "无法读取请求记录" });
      }
      if (!controller.signal.aborted && !cursor) timer = setTimeout(load, requestId ? 5_000 : 10_000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, cursor, refresh, requestId]);

  function filterBy(key: keyof typeof initialFilters, value: string) {
    setFilters((current) => ({ ...current, ...(key === "platform" ? { botId: "" } : {}), [key]: value }));
    setCursors([]);
  }

  function selectFilter(key: keyof typeof initialFilters, value: string) {
    filterBy(key, value === ALL_FILTER_VALUE ? "" : value);
  }

  function showRequest(id: string) {
    setRequestId(id);
    setCursors([]);
  }

  function refreshRequests() {
    setCursors([]);
    setRefresh((current) => current + 1);
  }

  function switchView(next: "traces" | "spans") {
    setViewMode(next);
    setCursors([]);
  }

  const traceId = snapshot?.traceId ?? requestId;
  return (
    <M3eCard className="gw-entity-card" variant="outlined">
      <section className={`gw-entity-body gw-monitor${requestId && compact ? " gw-monitor-trace-compact" : ""}`} aria-label="请求监控">
        {requestId ? <div className="gw-monitor-filters">
          <M3eButton variant="text" size="small" onClick={() => showRequest("")}>返回列表</M3eButton>
          {!compact && <><strong>完整链路</strong><code>{traceId}</code></>}
          <M3eButton variant="text" size="small" title={traceId} onClick={() => void copyToClipboard(traceId)}>复制 ID</M3eButton>
          <M3eButton variant="outlined" size="small" onClick={refreshRequests}>刷新</M3eButton>
          {!compact && snapshot && <span className="gw-entity-sub">共 {snapshot.records.length} 个 span · {snapshot.records.some((r) => r.outcome === "error") ? "存在失败步骤" : "全部正常"}</span>}
        </div> : <>
          <div className="gw-monitor-viewbar" role="tablist" aria-label="监控视图切换">
            <M3eButton variant={viewMode === "traces" ? "filled" : "outlined"} size="small"
              role="tab" aria-selected={viewMode === "traces"} onClick={() => switchView("traces")}>Traces 链路</M3eButton>
            <M3eButton variant={viewMode === "spans" ? "filled" : "outlined"} size="small"
              role="tab" aria-selected={viewMode === "spans"} onClick={() => switchView("spans")}>Spans 记录</M3eButton>
            <label className="gw-monitor-ping-toggle">
              <input type="checkbox" checked={!hidePings} onChange={(e) => { setHidePings(!e.currentTarget.checked); setCursors([]); }} />
              显示 Worker 巡检 ping
            </label>
          </div>
          <div className="gw-monitor-filters gw-monitor-filter-grid">
            <M3eDropdown label="时间" floatLabel="always" hideSubscript="always" value={filters.hours}
              onChange={(e) => filterBy("hours", fieldValue(e))}>
              <M3eOption value="0.25">最近 15 分钟</M3eOption>
              <M3eOption value="1">最近 1 小时</M3eOption>
              <M3eOption value="24">最近 24 小时</M3eOption>
              <M3eOption value="168">最近 7 天</M3eOption>
            </M3eDropdown>
            <M3eDropdown label="平台" floatLabel="always" hideSubscript="always" value={filters.platform || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("platform", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              {Object.entries(PLATFORM_LABELS).map(([value, label]) => (
                <M3eOption key={value} value={value}>{label}</M3eOption>
              ))}
            </M3eDropdown>
            <M3eDropdown label="Bot" floatLabel="always" hideSubscript="always" value={filters.botId || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("botId", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              {bots.filter((bot) => !filters.platform || bot.platform === filters.platform)
                .map((bot) => <M3eOption key={bot.id} value={bot.id}>{bot.label || bot.id}</M3eOption>)}
            </M3eDropdown>
            <M3eDropdown label="Worker" floatLabel="always" hideSubscript="always" value={filters.workerId || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("workerId", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              {workers.map((worker) => (
                <M3eOption key={worker.id} value={worker.id}>{worker.name || worker.id}</M3eOption>
              ))}
            </M3eDropdown>
            {viewMode === "spans" && <M3eDropdown label="方向" floatLabel="always" hideSubscript="always" value={filters.kind || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("kind", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              <M3eOption value="incoming">{KIND_LABELS.incoming}</M3eOption>
              <M3eOption value="routing">{KIND_LABELS.routing}</M3eOption>
              <M3eOption value="worker">{KIND_LABELS.worker}</M3eOption>
              <M3eOption value="platform">{KIND_LABELS.platform}</M3eOption>
              <M3eOption value="stage">{KIND_LABELS.stage}（细分子步骤）</M3eOption>
            </M3eDropdown>}
            <M3eDropdown label="结果" floatLabel="always" hideSubscript="always" value={filters.outcome || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("outcome", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              {Object.entries(OUTCOMES).map(([value, [label]]) => (
                <M3eOption key={value} value={value}>{label}</M3eOption>
              ))}
            </M3eDropdown>
            <M3eDropdown label="操作" floatLabel="always" hideSubscript="always" value={filters.operation || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("operation", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              {(snapshot?.operations ?? (filters.operation ? [filters.operation] : [])).map((op) => (
                <M3eOption key={op} value={op}>{op}</M3eOption>
              ))}
            </M3eDropdown>
          </div>
          <div className="gw-monitor-filters">
            <form className="gw-monitor-search" onSubmit={(event) => { event.preventDefault(); showRequest(search.trim()); }}>
              <M3eTextField
                type="search"
                label="Trace ID 或 Span ID"
                hideSubscript="always"
                hideCounter
                maxLength={64}
                required
                value={search}
                onInput={(event) => setSearch(fieldValue(event))}
              />
              <M3eButton type="submit" variant="filled" size="small">查找链路</M3eButton>
            </form>
            <M3eButton variant="outlined" size="small" onClick={refreshRequests}>刷新</M3eButton>
          </div>
        </>}
        {snapshot && !requestId && viewMode === "traces" && <>
          <dl className="gw-monitor-metrics">
            <div><dt>链路数</dt><dd>{snapshot.count.toLocaleString("zh-CN")}</dd></div>
            <div><dt>失败链路</dt><dd>{snapshot.errors}</dd></div>
            <div title="窗口内链路墙钟总耗时的 P50（含各子 span 从最早开始到最后结束）"><dt>链路 P50</dt><dd>{snapshot.p50Ms == null ? "—" : formatDuration(snapshot.p50Ms)}</dd></div>
            <div title="窗口内链路墙钟总耗时的 P95"><dt>链路 P95</dt><dd>{snapshot.p95Ms == null ? "—" : formatDuration(snapshot.p95Ms)}</dd></div>
          </dl>
        </>}
        {snapshot && !requestId && viewMode === "spans" && <>
          <dl className="gw-monitor-metrics">
            <div><dt>Span 记录</dt><dd>{snapshot.count.toLocaleString("zh-CN")}</dd></div>
            <div><dt>进行中</dt><dd>{snapshot.inProgress}</dd></div>
            <div><dt>失败</dt><dd>{snapshot.errors}</dd></div>
            <div title="当前筛选条件下的全部已完成记录"><dt>整体 P50</dt><dd>{snapshot.p50Ms == null ? "—" : formatDuration(snapshot.p50Ms)}</dd></div>
            <div title="当前筛选条件下的全部已完成记录"><dt>整体 P95</dt><dd>{snapshot.p95Ms == null ? "—" : formatDuration(snapshot.p95Ms)}</dd></div>
          </dl>
          <div className="gw-monitor-kind-stats" role="group" aria-label="按方向统计耗时">
            {KIND_ORDER.map((kind) => {
              const stat = snapshot.byKind?.find((item) => item.kind === kind);
              const active = filters.kind === kind;
              return (
                <button key={kind} type="button" className="gw-monitor-kind-stat" aria-pressed={active}
                  title={`点击${active ? "取消" : ""}只看「${KIND_LABELS[kind]}」，失败 ${stat?.errors ?? 0} 条，平均 ${stat?.avgMs == null ? "—" : formatDuration(stat.avgMs)}，最大 ${stat?.maxMs == null ? "—" : formatDuration(stat.maxMs)}`}
                  onClick={() => selectFilter("kind", active ? ALL_FILTER_VALUE : kind)}>
                  <span className="gw-monitor-kind-title">{KIND_LABELS[kind]}<small>{stat?.count ?? 0} 条</small></span>
                  <span className="gw-monitor-kind-values">
                    <span><small>P50</small>{stat?.p50Ms == null ? "—" : formatDuration(stat.p50Ms)}</span>
                    <span><small>P95</small>{stat?.p95Ms == null ? "—" : formatDuration(stat.p95Ms)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </>}
        {message && <p role="alert" className="gw-monitor-error">读取失败 · {message}</p>}
        {!snapshot && !message && <p role="status">正在加载请求记录…</p>}
        {!!snapshot?.writePending && <p role="status">有 {snapshot.writePending} 条记录等待写入。</p>}
        {!!snapshot?.droppedUpdates && <p role="status">写入缓冲区已丢弃 {snapshot.droppedUpdates} 次更新。</p>}
        {requestId && snapshot && (snapshot.records.length ? <SpanTreeWaterfall key={requestId} snapshot={snapshot} compact={compact} /> : <p className="gw-empty-state">该链路记录不存在或已被清理</p>)}
        {!requestId && snapshot && (viewMode === "traces"
          ? (snapshot.traces?.length ? <TraceListTable snapshot={snapshot} onOpen={showRequest} /> : <p className="gw-empty-state">当前时间范围内没有业务链路（可勾选上方「显示 Worker 巡检 ping」或调整筛选）</p>)
          : (snapshot.records.length
            ? <div className="gw-monitor-scroll" tabIndex={0} aria-label="Span 记录列表">
              <table className="gw-monitor-table">
                <thead><tr><th>开始时间</th><th>方向与操作</th><th>Bot / Worker</th><th>结果</th>
                  <th title="入口记录到响应就绪，各调用记录到操作结束；下方显示最耗时的阶段">耗时</th><th>查看链路</th></tr></thead>
                <tbody>{snapshot.records.map((record) => <tr key={record.id}>
                  <td><RecordTime value={record.startedAt} /></td>
                  <td><strong>{KIND_LABELS[record.kind] ?? record.kind}</strong><code>{record.operation}</code>
                    {(record.mediaBytes || record.mediaPath) && <span className="gw-entity-sub">
                      {[record.mediaBytes ? formatBytes(record.mediaBytes) : "", record.mediaPath ?? ""].filter(Boolean).join(" · ")}
                    </span>}
                  </td>
                  <td><RecordTarget record={record} /></td>
                  <td><RecordStatus record={record} />
                    {record.retries ? <span className="gw-entity-sub">重试 {record.retries} 次</span> : null}
                  </td>
                  <td>{record.durationMs === null ? "—" : formatDuration(record.durationMs)}
                    {topStage(record) && <span className="gw-entity-sub">{topStage(record)}</span>}
                  </td>
                  <td><button type="button" className="gw-monitor-trace" title={`查看完整链路 ${record.traceId}`}
                    aria-label={`查看链路 ${record.traceId}`} onClick={() => showRequest(record.traceId)}>
                    {record.traceId.slice(0, 8)}…
                  </button></td>
                </tr>)}</tbody>
              </table>
            </div> : <p className="gw-empty-state">当前没有符合条件的记录</p>))}
        {snapshot && !(compact && requestId) && <div className="gw-monitor-filters gw-monitor-footer">
          <small className="gw-entity-sub">
            {requestId ? `显示 ${snapshot.records.length} 个 span` : viewMode === "traces" ? `窗口内共 ${snapshot.count.toLocaleString("zh-CN")} 条链路，本页 ${snapshot.traces?.length ?? 0} 条` : `共 ${snapshot.count.toLocaleString("zh-CN")} 条，当前显示 ${snapshot.records.length} 条`}
            {!requestId && ` · 历史最多保留 ${snapshot.retentionMs / 86_400_000} 天、${snapshot.capacity.toLocaleString("zh-CN")} 条`}
          </small>
          {cursor && <M3eButton variant="text" size="small"
            onClick={() => setCursors((current) => current.slice(0, -1))}>上一页</M3eButton>}
          {snapshot.nextCursor && <M3eButton variant="text" size="small"
            onClick={() => setCursors((current) => [...current, snapshot.nextCursor!])}>下一页</M3eButton>}
        </div>}
      </section>
    </M3eCard>
  );
}

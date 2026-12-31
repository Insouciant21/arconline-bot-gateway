import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eDropdown } from "@m3e/react/dropdown";
import { M3eOption } from "@m3e/react/option";
import { M3eTextField } from "@m3e/react/text-field";
import { apiFetch, copyToClipboard, PLATFORM_LABELS, SCENE_LABELS, type BotItem, type WorkerItem } from "@/lib/api";
import type { RequestKind, RequestMonitorSnapshot, RequestRecord } from "../../../src/core/request-monitor.js";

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

function formatDuration(value: number): string {
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 2).replace(/\.?0+$/, "")} s`;
  return `${Math.round(value)} ms`;
}

function formatBytes(value: number): string {
  if (value >= 1 << 20) return `${(value / (1 << 20)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value} B`;
}

function stageLabel(key: string): string {
  if (key.startsWith("tg_")) return `Telegram ${key.slice(3)}`;
  return STAGE_LABELS[key] ?? key;
}

function topStage(record: RequestRecord): string {
  const entries = Object.entries(record.timings ?? {}).sort((a, b) => b[1] - a[1]);
  return entries.length ? `${stageLabel(entries[0][0])} ${formatDuration(entries[0][1])}` : "";
}
// M3E treats an empty option value as an empty selection and hides its label, so "all" needs a sentinel.
// Bot and Worker IDs only allow letters, digits, underscore and hyphen, so "*" cannot collide with an ID.
const ALL_FILTER_VALUE = "*";

function fieldValue(event: Event): string {
  return (event.currentTarget as unknown as { value: string }).value;
}

function RecordTime({ value }: { value: number }) {
  const iso = new Date(value).toISOString();
  return <time dateTime={iso} title={iso}>{time.format(value)}</time>;
}

function RecordStatus({ record }: { record: RequestRecord }) {
  const [label, style] = OUTCOMES[record.outcome];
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

function RequestTimeline({ snapshot }: { snapshot: RequestMonitorSnapshot }) {
  const traceStart = Math.min(...snapshot.records.map((r) => r.startedAt));
  const traceEnd = Math.max(...snapshot.records.map((r) => r.startedAt + (r.durationMs ?? 0)));
  const spanMs = Math.max(traceEnd - traceStart, 1);
  return <>
    <p className="gw-entity-sub gw-monitor-legend">
      横条相对本链路起点偏移，长度即该步耗时；下方标签为独立计时的阶段耗时（含嵌套，不相加）。
    </p>
    <ol className="gw-monitor-timeline" aria-label="请求处理时间线">
      {snapshot.records.map((record) => {
        const offsetMs = record.startedAt - traceStart;
        const duration = record.durationMs ?? 0;
        const leftPct = Math.min(100, (offsetMs / spanMs) * 100);
        const widthPct = Math.max(0.5, Math.min(100 - leftPct, (duration / spanMs) * 100));
        const stages = Object.entries(record.timings ?? {}).sort((a, b) => b[1] - a[1]);
        return (
          <li key={record.id} data-child={Boolean(record.parentId)}>
            <div className="gw-monitor-step">
              <strong>{KIND_LABELS[record.kind] ?? record.kind}</strong>
              <code>{record.operation}</code>
              <RecordTime value={record.startedAt} />
              <span>{record.durationMs !== null ? formatDuration(record.durationMs) : "进行中"}</span>
              {offsetMs > 0 && <span className="gw-entity-sub">起点后 +{formatDuration(offsetMs)}</span>}
            </div>
            <div className="gw-monitor-track" title={`相对链路起点 +${Math.round(offsetMs)} ms，耗时 ${Math.round(duration)} ms`}>
              <div className="gw-monitor-bar" style={{ marginInlineStart: `${leftPct}%`, width: `${widthPct}%` }} />
            </div>
            <div className="gw-monitor-step">
              <RecordStatus record={record} />
              {(record.botId || record.workerId || record.scene) && <RecordTarget record={record} />}
            </div>
            <div className="gw-monitor-step gw-entity-sub">
              {record.code && REASONS[record.code] && <code>{record.code}</code>}
              {record.command && <span>指令 <code>{record.command}</code></span>}
              {!!record.messageCount && <span>{record.messageCount} 条消息</span>}
              {!!record.attachmentCount && <span>{record.attachmentCount} 个附件</span>}
              {record.mediaType && <span>{record.mediaType}</span>}
              {record.mediaBytes !== undefined && record.mediaBytes > 0 && <span>{formatBytes(record.mediaBytes)}</span>}
              {record.mediaPath && <span>投递方式 {{ cache: "缓存命中", cache_refresh: "缓存过期后重传", chunked: "分片上传", gateway_url: "网关 URL 拉取", base64: "base64 直传", direct_url: "外链直拉" }[record.mediaPath] ?? record.mediaPath}</span>}
              {record.uploadParts !== undefined && <span>{record.uploadParts} 分片 / 并发 {record.uploadConcurrency}</span>}
              {record.retries !== undefined && record.retries > 0 && <span>重试 {record.retries} 次</span>}
              {record.platformTraceId && <span title={record.platformTraceId}>平台 Trace <code>{record.platformTraceId}</code></span>}
              {record.deliveryState === "unknown" && <span>送达待确认</span>}
              {record.deliveryState === "rejected" && <span>平台未接受</span>}
              {record.retryAfterSeconds !== undefined
                ? <span>{record.retryAfterSeconds} 秒后可重试</span>
                : record.retryable && <span>可重试</span>}
              {record.kind === "incoming" && record.requestId !== snapshot.traceId &&
                <span>回调请求 <code>{record.requestId}</code></span>}
            </div>
            {record.mediaFallback && <div className="gw-monitor-step gw-entity-sub">回退原因：<code>{record.mediaFallback}</code></div>}
            {stages.length > 0 && <div className="gw-monitor-stages">
              {stages.map(([key, value]) => (
                <span key={key} className="gw-monitor-stage" title={`${key}: ${value.toFixed(1)} ms`}>
                  {stageLabel(key)} <strong>{formatDuration(value)}</strong>
                </span>
              ))}
            </div>}
          </li>
        );
      })}
    </ol>
  </>;
}

export function MonitorView({ bots, workers }: { bots: BotItem[]; workers: WorkerItem[] }) {
  const [filters, setFilters] = React.useState(initialFilters);
  const [requestId, setRequestId] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [cursors, setCursors] = React.useState<string[]>([]);
  const [refresh, setRefresh] = React.useState(0);
  const [data, setData] = React.useState<{ url: string; snapshot: RequestMonitorSnapshot }>();
  const [error, setError] = React.useState<{ url: string; message: string }>();
  const query = new URLSearchParams();
  if (requestId) query.set("requestId", requestId);
  else for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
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
    setSearch(id);
    setRequestId(id);
    setCursors([]);
  }

  function refreshRequests() {
    setCursors([]);
    setRefresh((current) => current + 1);
  }

  const traceId = snapshot?.traceId ?? requestId;
  return (
    <M3eCard className="gw-entity-card" variant="outlined">
      <section className="gw-entity-body gw-monitor" aria-label="请求监控">
        {requestId ? <div className="gw-monitor-filters">
          <M3eButton variant="text" size="small" onClick={() => showRequest("")}>返回请求列表</M3eButton>
          <strong>请求链路</strong><code>{traceId}</code>
          <M3eButton variant="text" size="small" onClick={() => void copyToClipboard(traceId)}>复制 ID</M3eButton>
          <M3eButton variant="outlined" size="small" onClick={refreshRequests}>刷新</M3eButton>
        </div> : <>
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
            <M3eDropdown label="方向" floatLabel="always" hideSubscript="always" value={filters.kind || ALL_FILTER_VALUE}
              onChange={(e) => selectFilter("kind", fieldValue(e))}>
              <M3eOption value={ALL_FILTER_VALUE}>全部</M3eOption>
              {Object.entries(KIND_LABELS).map(([value, label]) => (
                <M3eOption key={value} value={value}>{label}</M3eOption>
              ))}
            </M3eDropdown>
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
                label="完整请求 ID"
                hideSubscript="always"
                hideCounter
                maxLength={36}
                required
                value={search}
                onInput={(event) => setSearch(fieldValue(event))}
              />
              <M3eButton type="submit" variant="filled" size="small">查找</M3eButton>
            </form>
            <M3eButton variant="outlined" size="small" onClick={refreshRequests}>刷新</M3eButton>
          </div>
        </>}
        {snapshot && !requestId && <>
          <dl className="gw-monitor-metrics">
            <div><dt>操作记录</dt><dd>{snapshot.count.toLocaleString("zh-CN")}</dd></div>
            <div><dt>进行中</dt><dd>{snapshot.inProgress}</dd></div>
            <div><dt>失败</dt><dd>{snapshot.errors}</dd></div>
            <div title="当前筛选条件下的全部已完成记录"><dt>整体 P50</dt><dd>{snapshot.p50Ms == null ? "—" : formatDuration(snapshot.p50Ms)}</dd></div>
            <div title="当前筛选条件下的全部已完成记录；可能混合不同方向"><dt>整体 P95</dt><dd>{snapshot.p95Ms == null ? "—" : formatDuration(snapshot.p95Ms)}</dd></div>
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
        {snapshot?.records.length ? requestId ? <RequestTimeline snapshot={snapshot} />
          : <div className="gw-monitor-scroll" tabIndex={0} aria-label="请求记录列表">
            <table className="gw-monitor-table">
              <thead><tr><th>开始时间</th><th>方向与操作</th><th>Bot / Worker</th><th>结果</th>
                <th title="入口记录到响应就绪，各调用记录到操作结束；下方显示最耗时的阶段">耗时</th><th>请求 ID</th></tr></thead>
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
                <td><button type="button" className="gw-monitor-trace" title={record.requestId}
                  aria-label={`查看请求 ${record.requestId}`} onClick={() => showRequest(record.traceId)}>
                  {record.requestId.slice(0, 8)}
                </button></td>
              </tr>)}</tbody>
            </table>
          </div> : snapshot && <p className="gw-empty-state">当前没有符合条件的记录</p>}
        {snapshot && <div className="gw-monitor-filters gw-monitor-footer">
          <small className="gw-entity-sub">
            共 {snapshot.count.toLocaleString("zh-CN")} 条，当前显示 {snapshot.records.length} 条。
            {!requestId && `历史最多保留 ${snapshot.retentionMs / 86_400_000} 天、${snapshot.capacity.toLocaleString("zh-CN")} 条。`}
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

import * as React from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { apiFetch, PLATFORM_LABELS } from "@/lib/api";
import type { RequestKind, RequestMonitorSnapshot, RequestRecord } from "../../../src/core/request-monitor.js";

const KIND_LABELS: Record<RequestKind, string> = {
  incoming: "进入网关", worker: "调用 Worker", platform: "平台投递",
};
const OUTCOMES: Record<RequestRecord["outcome"], [label: string, style: string]> = {
  running: ["进行中", "primary"], ok: ["完成", "on"], error: ["失败", "error"],
  fallback: ["已降级", "warn"], partial: ["部分完成", "warn"],
};
const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function MonitorView() {
  const [kind, setKind] = React.useState<RequestKind | "">("");
  const [requestId, setRequestId] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [errorsOnly, setErrorsOnly] = React.useState(false);
  const [refresh, setRefresh] = React.useState(0);
  const [data, setData] = React.useState<{ url: string; snapshot: RequestMonitorSnapshot }>();
  const [error, setError] = React.useState<{ url: string; message: string }>();
  const query = new URLSearchParams();
  if (kind) query.set("kind", kind);
  if (requestId) query.set("requestId", requestId);
  if (errorsOnly) query.set("errorsOnly", "1");
  const url = `/admin/requests?${query}`;
  const snapshot = data?.url === url ? data.snapshot : undefined;
  const message = error?.url === url ? error.message : undefined;

  React.useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      if (!document.hidden) {
        try {
          const result = await apiFetch<RequestMonitorSnapshot>(url, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!Array.isArray(result?.records)) throw new Error("请求记录响应不完整");
          setData({ url, snapshot: result });
          setError(undefined);
        } catch (err) {
          if (controller.signal.aborted) return;
          setError({ url, message: err instanceof Error ? err.message : "无法读取请求记录" });
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(load, 5_000);
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, refresh]);

  const showRequest = (id: string) => {
    setSearch(id);
    setKind("");
    setErrorsOnly(false);
    setRequestId(id);
  };

  return (
    <M3eCard className="gw-entity-card" variant="outlined">
      <section className="gw-entity-body gw-monitor" aria-label="请求监控">
        <div className="gw-monitor-filters">
          <label>方向 <select value={kind} onChange={(e) => setKind(e.target.value as RequestKind | "")}>
            <option value="">全部</option>
            {Object.entries(KIND_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label><input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} /> 只看失败</label>
          <form className="gw-monitor-search" onSubmit={(event) => { event.preventDefault(); showRequest(search.trim()); }}>
            <input type="search" aria-label="完整请求 ID" placeholder="完整请求 ID" maxLength={36} value={search}
              onChange={(event) => setSearch(event.target.value)} />
            <button className="gw-monitor-trace" type="submit">查找</button>
          </form>
          <M3eButton variant="outlined" size="small" onClick={() => setRefresh((n) => n + 1)}>刷新</M3eButton>
        </div>
        {requestId && <div className="gw-monitor-filters">
          <span>请求 ID <code>{requestId}</code></span>
          <M3eButton variant="text" size="small" onClick={() => showRequest("")}>清除请求 ID</M3eButton>
        </div>}
        {snapshot && <dl className="gw-monitor-metrics">
          <div><dt>记录数</dt><dd>{snapshot.count.toLocaleString("zh-CN")}</dd></div>
          <div><dt>进行中</dt><dd>{snapshot.inProgress}</dd></div>
          <div><dt>失败</dt><dd>{snapshot.errors}</dd></div>
          <div><dt>P95 耗时</dt><dd>{snapshot.p95Ms === null ? "—" : `${snapshot.p95Ms} ms`}</dd></div>
        </dl>}
        {message && <p role="alert" className="gw-monitor-error">刷新失败 · {message}</p>}
        {!snapshot && !message && <p role="status">正在加载请求记录…</p>}
        {snapshot && <small className="gw-entity-sub">
          查询最近 {snapshot.windowMs / 60_000} 分钟，内存上限 {snapshot.capacity.toLocaleString("zh-CN")} 条，当前显示 {snapshot.records.length} 条。进程重启后重新记录。
        </small>}
        {snapshot?.records.length ? <div className="gw-monitor-scroll" tabIndex={0} aria-label="请求记录列表">
          <table className="gw-monitor-table">
            <thead><tr><th>时间</th><th>方向与操作</th><th>Bot / Worker</th><th>结果</th><th title="入口记录到响应就绪，出站记录到操作结束">耗时</th><th>请求 ID</th></tr></thead>
            <tbody>{snapshot.records.map((record) => {
              const [label, style] = OUTCOMES[record.outcome];
              return <tr key={record.id}>
                <td><time dateTime={new Date(record.startedAt).toISOString()}>{time.format(record.startedAt)}</time></td>
                <td><strong>{KIND_LABELS[record.kind]}</strong><code>{record.operation}</code></td>
                <td>
                  {record.botId && <span>{record.platform ? PLATFORM_LABELS[record.platform] : "Bot"} · {record.botId}</span>}
                  {record.workerId && <span>Worker · {record.workerId}</span>}
                  {!record.botId && !record.workerId && "—"}
                </td>
                <td>
                  <span className={`gw-status-pill ${style}`}>{label}</span>
                  {record.httpStatus !== null && <span>{record.kind === "platform" ? "平台状态" : "HTTP"} {record.httpStatus}</span>}
                  {record.platformCode !== undefined && <span>平台错误码 {record.platformCode}</span>}
                  {record.deliveryState === "unknown" && <span>送达状态未知</span>}
                </td>
                <td>{record.durationMs === null ? "—" : `${record.durationMs} ms`}</td>
                <td><button type="button" className="gw-monitor-trace" title={record.requestId}
                  aria-label={`查看请求 ${record.requestId}`} onClick={() => showRequest(record.requestId)}>
                  {record.requestId.slice(0, 8)}
                </button></td>
              </tr>;
            })}</tbody>
          </table>
        </div> : snapshot && <p className="gw-empty-state">当前没有符合条件的请求</p>}
      </section>
    </M3eCard>
  );
}

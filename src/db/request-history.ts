import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { RequestFilter, RequestRecord } from "../core/request-monitor.js";

export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const REQUEST_CAPACITY = 50_000;
const PAGE_SIZE = 100;
const CURSOR = /^(\d{1,15}):(\d{1,15})$/;

export class RequestHistory {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS request_history (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        platform TEXT,
        bot_id TEXT,
        worker_id TEXT,
        outcome TEXT NOT NULL,
        duration_ms REAL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS request_history_time ON request_history(started_at, seq);
      CREATE INDEX IF NOT EXISTS request_history_trace ON request_history(trace_id, started_at, seq);
    `);
    this.prune();
    db.exec(`
      UPDATE request_history SET outcome = 'interrupted',
        data = json_set(data, '$.outcome', 'interrupted', '$.code', 'GATEWAY_RESTARTED')
      WHERE outcome = 'running'
    `);
  }

  private prune() {
    this.db.prepare("DELETE FROM request_history WHERE started_at < ?").run(Date.now() - REQUEST_RETENTION_MS);
    this.db.prepare("DELETE FROM request_history WHERE seq <= (SELECT max(seq) - ? FROM request_history)")
      .run(REQUEST_CAPACITY);
  }

  write(records: Iterable<RequestRecord>): void {
    const insert = this.db.prepare(`
      INSERT INTO request_history (id, trace_id, started_at, kind, platform, bot_id, worker_id, outcome, duration_ms, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET trace_id = excluded.trace_id, platform = excluded.platform,
        bot_id = excluded.bot_id, worker_id = excluded.worker_id, outcome = excluded.outcome,
        duration_ms = excluded.duration_ms, data = excluded.data
    `);
    this.db.exec("BEGIN");
    try {
      for (const record of records) {
        insert.run(record.id, record.traceId, record.startedAt, record.kind, record.platform ?? null,
          record.botId ?? null, record.workerId ?? null, record.outcome, record.durationMs, JSON.stringify(record));
      }
      this.prune();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  read(filter: RequestFilter, windowMs: number) {
    const where = ["started_at >= ?"];
    const params: SQLInputValue[] = [Date.now() - windowMs];
    // Resolve the trace before filtering its steps so a successful entry can show downstream errors.
    const trace = filter.requestId
      ? this.db.prepare("SELECT trace_id FROM request_history WHERE id = ?").get(filter.requestId)?.trace_id
        ?? filter.requestId
      : undefined;
    for (const [column, value] of Object.entries({
      trace_id: trace,
      kind: filter.kind,
      platform: filter.platform,
      bot_id: filter.botId,
      worker_id: filter.workerId,
      outcome: filter.errorsOnly ? "error" : filter.outcome,
    })) {
      if (value === undefined) continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    const selection = `FROM request_history WHERE ${where.join(" AND ")}`;
    const summary = this.db.prepare(`
      SELECT count(*) AS count, count(duration_ms) AS completed,
        count(*) FILTER (WHERE outcome = 'error') AS errors,
        count(*) FILTER (WHERE outcome = 'running') AS inProgress
      ${selection}
    `).get(...params) as { count: number; completed: number; errors: number; inProgress: number };
    const percentileOffset = Math.ceil(summary.completed * 0.95) - 1;
    const percentile = percentileOffset < 0 ? undefined : this.db.prepare(`
      SELECT duration_ms ${selection} AND duration_ms IS NOT NULL ORDER BY duration_ms LIMIT 1 OFFSET ?
    `).get(...params, percentileOffset);

    const chronological = trace !== undefined;
    const cursor = CURSOR.exec(filter.cursor ?? "");
    const afterCursor = cursor ? ` AND (started_at, seq) ${chronological ? ">" : "<"} (?, ?)` : "";
    const order = chronological ? "started_at, seq" : "started_at DESC, seq DESC";
    const page = this.db.prepare(`
      SELECT seq, data ${selection}${afterCursor} ORDER BY ${order} LIMIT ?
    `).all(...params, ...(cursor ? [Number(cursor[1]), Number(cursor[2])] : []), PAGE_SIZE + 1);
    const rows = page.slice(0, PAGE_SIZE);
    const records = rows.map(({ data }) => JSON.parse(data as string) as RequestRecord);
    const last = records.at(-1);
    return {
      count: summary.count, errors: summary.errors, inProgress: summary.inProgress,
      p95Ms: typeof percentile?.duration_ms === "number" ? percentile.duration_ms : null,
      traceId: typeof trace === "string" ? trace : null,
      records, nextCursor: last && page.length > PAGE_SIZE ? `${last.startedAt}:${rows.at(-1)?.seq}` : null,
    };
  }
}

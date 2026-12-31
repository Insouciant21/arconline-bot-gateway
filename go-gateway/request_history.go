package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	historyRetention = 7 * 24 * time.Hour
	historyCapacity  = 50_000
	historyPageSize  = 100
)

var (
	historyCursor             = regexp.MustCompile(`^([0-9]{1,15}):([0-9]{1,15})$`)
	historyTraceParamPattern  = regexp.MustCompile(`^([0-9a-fA-F]{32}|[0-9a-fA-F-]{36})$`)
	historyTraceCursorPattern = regexp.MustCompile(`^([0-9]{1,15})\.([A-Za-z0-9-]{1,64})$`)
)

func initRequestHistory(db *sql.DB) error {
	if _, err := db.Exec(`UPDATE request_history SET outcome = 'interrupted',
		data = json_set(data, '$.outcome', 'interrupted', '$.code', 'GATEWAY_RESTARTED')
		WHERE outcome = 'running'`); err != nil {
		return err
	}
	return pruneRequestHistory(context.Background(), db)
}

type sqlExecer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func pruneRequestHistory(ctx context.Context, db sqlExecer) error {
	if _, err := db.ExecContext(ctx, "DELETE FROM request_history WHERE started_at < ?", time.Now().Add(-historyRetention).UnixMilli()); err != nil {
		return err
	}
	_, err := db.ExecContext(ctx, "DELETE FROM request_history WHERE seq <= (SELECT max(seq) - ? FROM request_history)", historyCapacity)
	return err
}

func writeRequestHistory(ctx context.Context, db *sql.DB, batch []requestRecord) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO request_history
		(id, trace_id, started_at, kind, platform, bot_id, worker_id, outcome, duration_ms, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET trace_id = excluded.trace_id, platform = excluded.platform,
			bot_id = excluded.bot_id, worker_id = excluded.worker_id, outcome = excluded.outcome,
			duration_ms = excluded.duration_ms, data = excluded.data`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, r := range batch {
		raw, err := json.Marshal(r)
		if err != nil {
			return err
		}
		if _, err = stmt.ExecContext(ctx, r.ID, r.TraceID, r.StartedAt, r.Kind, nullString(r.Platform),
			nullString(r.BotID), nullString(r.WorkerID), r.Outcome, r.DurationMS, string(raw)); err != nil {
			return err
		}
	}
	if err = pruneRequestHistory(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

func nullString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

type historyKindStats struct {
	Kind   string   `json:"kind"`
	Count  int      `json:"count"`
	P50    *float64 `json:"p50Ms"`
	P95    *float64 `json:"p95Ms"`
	Avg    *float64 `json:"avgMs"`
	Max    *float64 `json:"maxMs"`
	Errors int      `json:"errors"`
}

type historyTraceItem struct {
	TraceID     string  `json:"traceId"`
	RootID      string  `json:"rootId"`
	RootOp      string  `json:"rootOperation"`
	BotID       string  `json:"botId,omitempty"`
	WorkerID    string  `json:"workerId,omitempty"`
	Platform    string  `json:"platform,omitempty"`
	StartedAt   int64   `json:"startedAt"`
	EndAt       int64   `json:"endAt"`
	DurationMS  float64 `json:"durationMs"`
	SpanCount   int     `json:"spanCount"`
	ErrorCount  int     `json:"errorCount"`
	HasFallback bool    `json:"hasFallback"`
}

type historyPage struct {
	Records     []json.RawMessage  `json:"records"`
	Count       int                `json:"count"`
	Errors      int                `json:"errors"`
	InProgress  int                `json:"inProgress"`
	P50         *float64           `json:"p50Ms"`
	P95         *float64           `json:"p95Ms"`
	ByKind      []historyKindStats `json:"byKind"`
	Operations  []string           `json:"operations"`
	WindowMS    int64              `json:"windowMs"`
	Capacity    int                `json:"capacity"`
	RetentionMS int64              `json:"retentionMs"`
	TraceID     *string            `json:"traceId"`
	NextCursor  *string            `json:"nextCursor"`
	Traces      []historyTraceItem `json:"traces,omitempty"`
	Pending     int                `json:"writePending"`
	Dropped     uint64             `json:"droppedUpdates"`
}

var historyOperationPattern = regexp.MustCompile(`^[A-Za-z0-9 _()./{:-]+$`)

func validHistoryOperation(op string) bool {
	return len(op) <= 80 && op != "" && historyOperationPattern.MatchString(op)
}

func historyWhere(conds []string) string {
	if len(conds) == 0 {
		return ""
	}
	return " WHERE " + strings.Join(conds, " AND ")
}

func historyPercentilesTable(ctx context.Context, tx *sql.Tx, fromExpr, whereSQL string, args []any) (p50, p95 *float64, err error) {
	err = tx.QueryRowContext(ctx, `WITH ranked AS (
		SELECT duration_ms AS d, row_number() OVER (ORDER BY duration_ms) AS rn, count(*) OVER () AS n
		FROM `+fromExpr+whereSQL+` AND duration_ms IS NOT NULL)
		SELECT max(CASE WHEN rn = (n + 1) / 2 THEN d END), max(CASE WHEN rn = (n * 95 + 99) / 100 THEN d END)
		FROM ranked WHERE rn IN ((n + 1) / 2, (n * 95 + 99) / 100)`, args...).Scan(&p50, &p95)
	if err == sql.ErrNoRows {
		return nil, nil, nil
	}
	return p50, p95, err
}

func readRequestHistory(ctx context.Context, db *sql.DB, filter url.Values) (historyPage, error) {
	id := strings.ToLower(filter.Get("requestId"))
	window := 24 * time.Hour
	if id != "" {
		window = historyRetention
	} else if hours, err := strconv.ParseFloat(filter.Get("hours"), 64); err == nil && hours > 0 && !math.IsInf(hours, 0) {
		window = time.Duration(min(hours, historyRetention.Hours()) * float64(time.Hour))
	}
	page := historyPage{Records: []json.RawMessage{}, ByKind: []historyKindStats{}, Operations: []string{},
		WindowMS: window.Milliseconds(), Capacity: historyCapacity, RetentionMS: historyRetention.Milliseconds()}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return page, err
	}
	defer tx.Rollback()
	since := time.Now().Add(-window).UnixMilli()

	opsRows, err := tx.QueryContext(ctx, "SELECT DISTINCT json_extract(data, '$.operation') FROM request_history WHERE started_at >= ? ORDER BY 1 LIMIT 100", since)
	if err != nil {
		return page, err
	}
	for opsRows.Next() {
		var op sql.NullString
		if err := opsRows.Scan(&op); err != nil {
			opsRows.Close()
			return page, err
		}
		if op.Valid && validHistoryOperation(op.String) {
			page.Operations = append(page.Operations, op.String)
		}
	}
	opsRows.Close()

	kind, platform, outcome := filter.Get("kind"), filter.Get("platform"), filter.Get("outcome")
	if !oneOf(kind, "incoming", "routing", "worker", "platform", "stage") {
		kind = ""
	}
	if !oneOf(platform, "qq", "telegram") {
		platform = ""
	}
	if !oneOf(outcome, "running", "ok", "error", "skipped", "fallback", "partial", "interrupted") {
		outcome = ""
	}
	if filter.Get("errorsOnly") == "1" {
		outcome = "error"
	}
	operation := ""
	if op := filter.Get("operation"); validHistoryOperation(op) {
		operation = op
	}

	// 1) Trace detail mode: fetch the complete span tree for this trace (including cross-process parent_id descendants).
	if id != "" {
		trace := id
		err := tx.QueryRowContext(ctx, "SELECT trace_id FROM request_history WHERE id = ?", id).Scan(&trace)
		if errors.Is(err, sql.ErrNoRows) {
			trace = id
		} else if err != nil {
			return page, err
		}
		page.TraceID = &trace
		cte := `WITH RECURSIVE tree(id) AS (
			SELECT id FROM request_history WHERE trace_id = ?
			UNION
			SELECT r.id FROM request_history r JOIN tree t ON json_extract(r.data, '$.parentId') = t.id
		) `
		conds := []string{"1=1"}
		args := []any{trace}
		for _, pair := range [][2]string{{"kind", kind}, {"platform", platform}, {"bot_id", filter.Get("botId")},
			{"worker_id", filter.Get("workerId")}, {"outcome", outcome}, {"operation", operation}} {
			if pair[1] == "" {
				continue
			}
			if pair[0] == "operation" {
				conds = append(conds, "json_extract(r.data, '$.operation') = ?")
			} else {
				conds = append(conds, "r."+pair[0]+" = ?")
			}
			args = append(args, pair[1])
		}
		rows, qerr := tx.QueryContext(ctx, cte+`SELECT r.seq, r.started_at, r.data FROM tree JOIN request_history r ON r.id = tree.id`+
			historyWhere(conds)+` ORDER BY r.started_at, r.seq LIMIT 2000`, args...)
		if qerr != nil {
			return page, qerr
		}
		var seq, at int64
		for rows.Next() {
			var raw string
			if err := rows.Scan(&seq, &at, &raw); err != nil {
				rows.Close()
				return page, err
			}
			page.Records = append(page.Records, json.RawMessage(raw))
		}
		rows.Close()
		page.Count = len(page.Records)
		for _, raw := range page.Records {
			var r requestRecord
			if json.Unmarshal(raw, &r) == nil {
				if r.Outcome == "error" {
					page.Errors++
				}
				if r.Outcome == "running" {
					page.InProgress++
				}
			}
		}
		return page, nil
	}

	// 2) Traces overview mode (Cloudflare Traces list): one summary row per trace.
	if filter.Get("view") == "traces" {
		return readTracesView(ctx, tx, filter, since, platform, filter.Get("botId"), filter.Get("workerId"), outcome, operation)
	}

	// 3) Spans list mode: default filters to top-level business spans; kind=stage inspects fine-grained child spans.
	conds := []string{"started_at >= ?"}
	args := []any{since}
	if kind != "" {
		conds = append(conds, "kind = ?")
		args = append(args, kind)
	} else {
		conds = append(conds, `kind != 'stage'`)
	}
	if filter.Get("hidePings") == "1" {
		conds = append(conds, `NOT (kind = 'worker' AND json_extract(data, '$.operation') = 'POST ping')`)
	}
	if platform != "" {
		conds = append(conds, "platform = ?")
		args = append(args, platform)
	}
	if filter.Get("botId") != "" {
		conds = append(conds, "bot_id = ?")
		args = append(args, filter.Get("botId"))
	}
	if filter.Get("workerId") != "" {
		conds = append(conds, "worker_id = ?")
		args = append(args, filter.Get("workerId"))
	}
	if outcome != "" {
		conds = append(conds, "outcome = ?")
		args = append(args, outcome)
	}
	if operation != "" {
		conds = append(conds, "json_extract(data, '$.operation') = ?")
		args = append(args, operation)
	}
	baseWhere := historyWhere(conds)
	err = tx.QueryRowContext(ctx, `SELECT count(*),
		count(*) FILTER (WHERE outcome = 'error'), count(*) FILTER (WHERE outcome = 'running') FROM request_history`+baseWhere, args...).
		Scan(&page.Count, &page.Errors, &page.InProgress)
	if err != nil {
		return page, err
	}
	if page.P50, page.P95, err = historyPercentilesTable(ctx, tx, "request_history", baseWhere, args); err != nil {
		return page, err
	}

	// Per-kind breakdown ignores the kind filter (still top-level kinds only) so peer kinds remain comparable.
	kindWhere, kindArgs := []string{"started_at >= ?", `kind != 'stage'`}, []any{since}
	for _, pair := range [][2]string{{"platform", platform}, {"bot_id", filter.Get("botId")},
		{"worker_id", filter.Get("workerId")}, {"outcome", outcome}} {
		if pair[1] != "" {
			kindWhere = append(kindWhere, pair[0]+" = ?")
			kindArgs = append(kindArgs, pair[1])
		}
	}
	if operation != "" {
		kindWhere = append(kindWhere, "json_extract(data, '$.operation') = ?")
		kindArgs = append(kindArgs, operation)
	}
	kindSelection := historyWhere(kindWhere)
	for _, k := range []string{"incoming", "routing", "worker", "platform"} {
		stats := historyKindStats{Kind: k}
		ka := append(append([]any{}, kindArgs...), k)
		err = tx.QueryRowContext(ctx, `SELECT count(*), count(*) FILTER (WHERE outcome = 'error'),
			avg(duration_ms), max(duration_ms) FROM request_history`+kindSelection+` AND kind = ?`, ka...).
			Scan(&stats.Count, &stats.Errors, &stats.Avg, &stats.Max)
		if err != nil {
			return page, err
		}
		if stats.P50, stats.P95, err = historyPercentilesTable(ctx, tx, "request_history", kindSelection+` AND kind = ?`, ka); err != nil {
			return page, err
		}
		page.ByKind = append(page.ByKind, stats)
	}

	listConds, listArgs := append([]string{}, conds...), append([]any{}, args...)
	if match := historyCursor.FindStringSubmatch(filter.Get("cursor")); len(match) > 0 {
		at, _ := strconv.ParseInt(match[1], 10, 64)
		seq, _ := strconv.ParseInt(match[2], 10, 64)
		listConds = append(listConds, "(started_at, seq) < (?, ?)")
		listArgs = append(listArgs, at, seq)
	}
	rows, err := tx.QueryContext(ctx, "SELECT seq, started_at, data FROM request_history"+historyWhere(listConds)+
		" ORDER BY started_at DESC, seq DESC LIMIT ?", append(listArgs, historyPageSize+1)...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	var seq, at int64
	for rows.Next() {
		if len(page.Records) == historyPageSize {
			cursor := strconv.FormatInt(at, 10) + ":" + strconv.FormatInt(seq, 10)
			page.NextCursor = &cursor
			break
		}
		var raw string
		if err := rows.Scan(&seq, &at, &raw); err != nil {
			return page, err
		}
		page.Records = append(page.Records, json.RawMessage(raw))
	}
	return page, rows.Err()
}

// readTracesView returns one summary row per trace (Cloudflare Traces list), excluding pure worker ping heartbeats
// by default so end-to-end request traces stand out.
func readTracesView(ctx context.Context, tx *sql.Tx, filter url.Values, since int64, platform, botID, workerID, outcome, operation string) (historyPage, error) {
	windowHours := 24.0
	if h, err := strconv.ParseFloat(filter.Get("hours"), 64); err == nil && h > 0 {
		windowHours = min(h, historyRetention.Hours())
	}
	page := historyPage{Records: []json.RawMessage{}, ByKind: []historyKindStats{}, Operations: []string{},
		WindowMS: int64(windowHours * float64(time.Hour.Milliseconds())), Capacity: historyCapacity, RetentionMS: historyRetention.Milliseconds()}
	traces := []historyTraceItem{}

	conds := []string{"started_at >= ?"}
	args := []any{since}
	if filter.Get("includePings") != "1" {
		conds = append(conds, `NOT (kind = 'worker' AND json_extract(data, '$.operation') = 'POST ping')`)
	}
	for _, pair := range [][2]string{{"platform", platform}, {"bot_id", botID}, {"worker_id", workerID}} {
		if pair[1] != "" {
			conds = append(conds, pair[0]+" = ?")
			args = append(args, pair[1])
		}
	}
	if operation != "" {
		conds = append(conds, "json_extract(data, '$.operation') = ?")
		args = append(args, operation)
	}
	having := ""
	outerArgs := append([]any{}, args...)
	if outcome == "error" {
		having = " AND a.error_count > 0"
	} else if outcome != "" {
		having = " AND EXISTS (SELECT 1 FROM request_history x WHERE x.trace_id = f.trace_id AND x.outcome = ? LIMIT 1)"
		outerArgs = append(outerArgs, outcome)
	}
	if match := historyTraceCursorPattern.FindStringSubmatch(filter.Get("cursor")); len(match) > 0 {
		cursorEnd, _ := strconv.ParseInt(match[1], 10, 64)
		having += " AND (a.max_at < ? OR (a.max_at = ? AND f.trace_id < ?))"
		outerArgs = append(outerArgs, cursorEnd, cursorEnd, match[2])
	}
	aggCte := `WITH filtered AS (
		SELECT trace_id, id, started_at, duration_ms, outcome, kind, platform, bot_id, worker_id, data,
			row_number() OVER (PARTITION BY trace_id ORDER BY CASE WHEN kind = 'incoming' THEN 0 WHEN kind = 'stage' THEN 2 ELSE 1 END, started_at, seq) AS rn
		FROM request_history` + historyWhere(conds) + `
	), agg AS (
		SELECT trace_id, count(*) AS span_count,
			min(started_at) AS min_at, max(CAST(started_at + coalesce(duration_ms, 0) AS INTEGER)) AS max_at,
			sum(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS error_count,
			max(CASE WHEN outcome = 'fallback' OR json_extract(data, '$.mediaFallback') IS NOT NULL THEN 1 ELSE 0 END) AS has_fallback
		FROM filtered GROUP BY trace_id
	)`
	// Window-wide trace aggregates (unaffected by trace-level cursor/having limit so summary cards show totals).
	err := tx.QueryRowContext(ctx, aggCte+`SELECT count(*), COALESCE(sum(CASE WHEN error_count > 0 THEN 1 ELSE 0 END), 0) FROM agg`, args...).Scan(&page.Count, &page.Errors)
	if err != nil {
		return page, err
	}
	// Trace wall-clock P50/P95 from root span durations (representative end-to-end latency of the trace).
	var p50, p95 *float64
	err = tx.QueryRowContext(ctx, aggCte+`, ranked AS (
		SELECT max_at - min_at AS d, row_number() OVER (ORDER BY max_at - min_at) AS rn, count(*) OVER () AS n FROM agg
	)
	SELECT max(CASE WHEN rn = (n + 1) / 2 THEN d END), max(CASE WHEN rn = (n * 95 + 99) / 100 THEN d END)
	FROM ranked WHERE rn IN ((n + 1) / 2, (n * 95 + 99) / 100)`, args...).Scan(&p50, &p95)
	if err != nil {
		return page, err
	}
	page.P50, page.P95 = p50, p95

	query := aggCte + `SELECT f.trace_id, f.id, COALESCE(json_extract(f.data, '$.operation'), ''), f.bot_id, f.worker_id, f.platform,
		f.started_at, a.max_at, max(a.max_at - a.min_at, 0), a.span_count, a.error_count, a.has_fallback
		FROM filtered f JOIN agg a ON a.trace_id = f.trace_id WHERE f.rn = 1` + having + `
		ORDER BY a.max_at DESC, f.trace_id DESC LIMIT ?`
	outerArgs = append(outerArgs, historyPageSize+1)
	rows, err := tx.QueryContext(ctx, query, outerArgs...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var item historyTraceItem
		var bot, worker, plat sql.NullString
		var fallback int
		if err := rows.Scan(&item.TraceID, &item.RootID, &item.RootOp, &bot, &worker, &plat, &item.StartedAt, &item.EndAt, &item.DurationMS, &item.SpanCount, &item.ErrorCount, &fallback); err != nil {
			return page, err
		}
		item.BotID, item.WorkerID, item.Platform = bot.String, worker.String, plat.String
		item.HasFallback = fallback != 0
		if len(traces) == historyPageSize {
			last := traces[len(traces)-1]
			c := strconv.FormatInt(last.EndAt, 10) + "." + last.TraceID
			page.NextCursor = &c
			break
		}
		traces = append(traces, item)
	}
	page.Traces = traces
	return page, rows.Err()
}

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

var historyCursor = regexp.MustCompile(`^([0-9]{1,15}):([0-9]{1,15})$`)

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
	Pending     int                `json:"writePending"`
	Dropped     uint64             `json:"droppedUpdates"`
}

var historyOperationPattern = regexp.MustCompile(`^[A-Za-z0-9 _()./{:-]+$`)

func validHistoryOperation(op string) bool {
	return len(op) <= 80 && op != "" && historyOperationPattern.MatchString(op)
}

func historyPercentiles(ctx context.Context, tx *sql.Tx, fromWhere string, args []any) (p50, p95 *float64, err error) {
	err = tx.QueryRowContext(ctx, `WITH ranked AS (
		SELECT duration_ms AS d, row_number() OVER (ORDER BY duration_ms) AS rn, count(*) OVER () AS n
		FROM request_history`+fromWhere+` AND duration_ms IS NOT NULL)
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
	// Offer the observed operation names in the time window before narrower filters.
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

	where := []string{"started_at >= ?"}
	args := []any{since}
	if id != "" {
		trace := id
		err := tx.QueryRowContext(ctx, "SELECT trace_id FROM request_history WHERE id = ?", id).Scan(&trace)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return page, err
		}
		page.TraceID = &trace
		where = append(where, "trace_id = ?")
		args = append(args, trace)
	}
	kind, platform, outcome := filter.Get("kind"), filter.Get("platform"), filter.Get("outcome")
	if !oneOf(kind, "incoming", "routing", "worker", "platform") {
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
	for _, pair := range [][2]string{{"kind", kind}, {"platform", platform}, {"bot_id", filter.Get("botId")},
		{"worker_id", filter.Get("workerId")}, {"outcome", outcome}, {"operation", operation}} {
		if pair[0] == "operation" {
			pair[0] = "json_extract(data, '$.operation')"
		}
		if pair[1] != "" {
			where = append(where, pair[0]+" = ?")
			args = append(args, pair[1])
		}
	}
	selection := " WHERE " + strings.Join(where, " AND ")
	err = tx.QueryRowContext(ctx, `SELECT count(*),
		count(*) FILTER (WHERE outcome = 'error'), count(*) FILTER (WHERE outcome = 'running') FROM request_history`+selection, args...).
		Scan(&page.Count, &page.Errors, &page.InProgress)
	if err != nil {
		return page, err
	}
	if page.P50, page.P95, err = historyPercentiles(ctx, tx, selection, args); err != nil {
		return page, err
	}
	// Per-kind breakdown ignores the kind filter so switching direction keeps comparable peers visible.
	kindWhere, kindArgs := []string{"started_at >= ?"}, []any{since}
	if id != "" {
		kindWhere, kindArgs = append(kindWhere, "trace_id = ?"), append(kindArgs, page.TraceID)
	}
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
	kindSelection := " WHERE " + strings.Join(kindWhere, " AND ")
	for _, k := range []string{"incoming", "routing", "worker", "platform"} {
		stats := historyKindStats{Kind: k}
		ka := append(append([]any{}, kindArgs...), k)
		err = tx.QueryRowContext(ctx, `SELECT count(*), count(*) FILTER (WHERE outcome = 'error'),
			avg(duration_ms), max(duration_ms) FROM request_history`+kindSelection+` AND kind = ?`, ka...).
			Scan(&stats.Count, &stats.Errors, &stats.Avg, &stats.Max)
		if err != nil {
			return page, err
		}
		if stats.P50, stats.P95, err = historyPercentiles(ctx, tx, kindSelection+" AND kind = ?", ka); err != nil {
			return page, err
		}
		page.ByKind = append(page.ByKind, stats)
	}
	order, comparison := "started_at DESC, seq DESC", "<"
	if page.TraceID != nil {
		order, comparison = "started_at, seq", ">"
	}
	if match := historyCursor.FindStringSubmatch(filter.Get("cursor")); len(match) > 0 {
		at, _ := strconv.ParseInt(match[1], 10, 64)
		seq, _ := strconv.ParseInt(match[2], 10, 64)
		selection += " AND (started_at, seq) " + comparison + " (?, ?)"
		args = append(args, at, seq)
	}
	rows, err := tx.QueryContext(ctx, "SELECT seq, started_at, data FROM request_history"+selection+" ORDER BY "+order+" LIMIT ?", append(args, historyPageSize+1)...)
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

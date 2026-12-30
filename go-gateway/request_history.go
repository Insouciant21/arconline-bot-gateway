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

type historyPage struct {
	Records     []json.RawMessage `json:"records"`
	Count       int               `json:"count"`
	Errors      int               `json:"errors"`
	InProgress  int               `json:"inProgress"`
	P95         *float64          `json:"p95Ms"`
	WindowMS    int64             `json:"windowMs"`
	Capacity    int               `json:"capacity"`
	RetentionMS int64             `json:"retentionMs"`
	TraceID     *string           `json:"traceId"`
	NextCursor  *string           `json:"nextCursor"`
	Pending     int               `json:"writePending"`
	Dropped     uint64            `json:"droppedUpdates"`
}

func readRequestHistory(ctx context.Context, db *sql.DB, filter url.Values) (historyPage, error) {
	id := strings.ToLower(filter.Get("requestId"))
	window := 24 * time.Hour
	if id != "" {
		window = historyRetention
	} else if hours, err := strconv.ParseFloat(filter.Get("hours"), 64); err == nil && hours > 0 && !math.IsInf(hours, 0) {
		window = time.Duration(min(hours, historyRetention.Hours()) * float64(time.Hour))
	}
	page := historyPage{Records: []json.RawMessage{}, WindowMS: window.Milliseconds(),
		Capacity: historyCapacity, RetentionMS: historyRetention.Milliseconds()}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return page, err
	}
	defer tx.Rollback()
	where := []string{"started_at >= ?"}
	args := []any{time.Now().Add(-window).UnixMilli()}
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
	for _, pair := range [][2]string{{"kind", kind}, {"platform", platform}, {"bot_id", filter.Get("botId")},
		{"worker_id", filter.Get("workerId")}, {"outcome", outcome}} {
		if pair[1] != "" {
			where = append(where, pair[0]+" = ?")
			args = append(args, pair[1])
		}
	}
	selection := " FROM request_history WHERE " + strings.Join(where, " AND ")
	var completed int
	err = tx.QueryRowContext(ctx, `SELECT count(*), count(duration_ms),
		count(*) FILTER (WHERE outcome = 'error'), count(*) FILTER (WHERE outcome = 'running')`+selection, args...).
		Scan(&page.Count, &completed, &page.Errors, &page.InProgress)
	if err != nil {
		return page, err
	}
	if completed > 0 {
		offset := (completed*95+99)/100 - 1
		err = tx.QueryRowContext(ctx, "SELECT duration_ms"+selection+" AND duration_ms IS NOT NULL ORDER BY duration_ms LIMIT 1 OFFSET ?", append(args, offset)...).Scan(&page.P95)
		if err != nil {
			return page, err
		}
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
	rows, err := tx.QueryContext(ctx, "SELECT seq, started_at, data"+selection+" ORDER BY "+order+" LIMIT ?", append(args, historyPageSize+1)...)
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

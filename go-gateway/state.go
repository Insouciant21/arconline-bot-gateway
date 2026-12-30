package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"
)

const eventRetention = 24 * time.Hour

type botRecord struct {
	id, platform, credentials, createdAt, updatedAt string
	label                                           *string
	enabled                                         bool
}

type workerGrant struct {
	botID, workerID, inboundMode, createdAt, updatedAt  string
	commandPrefix                                       *string
	enabled, exposeAliases, allowProactive, allowManage bool
	allowedScenes, proactiveScenes                      []string
	priority                                            int
}

type rowScanner interface {
	Scan(...any) error
}

func scanBot(row rowScanner) (botRecord, error) {
	var bot botRecord
	err := row.Scan(&bot.id, &bot.platform, &bot.label, &bot.credentials, &bot.enabled, &bot.createdAt, &bot.updatedAt)
	return bot, err
}

func (r *repository) bot(ctx context.Context, id string) (botRecord, error) {
	return scanBot(r.db.QueryRowContext(ctx,
		"SELECT id, platform, label, credentials_enc, enabled, created_at, updated_at FROM bots WHERE id = ?", id))
}

const grantColumns = "bot_id, worker_id, inbound_mode, command_prefix, enabled, expose_aliases, allow_proactive, allow_manage, allowed_scenes_json, proactive_scenes_json, priority, created_at, updated_at"

func scanGrant(row rowScanner) (workerGrant, error) {
	var grant workerGrant
	var allowed, proactive string
	err := row.Scan(&grant.botID, &grant.workerID, &grant.inboundMode, &grant.commandPrefix, &grant.enabled,
		&grant.exposeAliases, &grant.allowProactive, &grant.allowManage, &allowed, &proactive,
		&grant.priority, &grant.createdAt, &grant.updatedAt)
	if err == nil {
		grant.allowedScenes = storedScenes(allowed)
		grant.proactiveScenes = storedScenes(proactive)
	}
	return grant, err
}

func storedScenes(raw string) []string {
	var decoded []any
	if json.Unmarshal([]byte(raw), &decoded) != nil || decoded == nil {
		return []string{"c2c"}
	}
	scenes := make([]string, 0, len(decoded))
	for _, value := range decoded {
		scene, ok := value.(string)
		if ok && validScene(scene) && !slices.Contains(scenes, scene) {
			scenes = append(scenes, scene)
		}
	}
	return scenes
}

func validScene(scene string) bool {
	return scene == "c2c" || scene == "group" || scene == "channel" || scene == "channelDm"
}

func platformScene(platform, scene string) bool {
	return validScene(scene) && (platform == "qq" || platform == "telegram" && scene != "channelDm")
}

func (r *repository) grant(ctx context.Context, botID, workerID string) (workerGrant, error) {
	return scanGrant(r.db.QueryRowContext(ctx, "SELECT "+grantColumns+" FROM grants WHERE bot_id = ? AND worker_id = ?", botID, workerID))
}

func (r *repository) workerGrants(ctx context.Context, workerID string) ([]workerGrant, error) {
	rows, err := r.db.QueryContext(ctx, "SELECT "+grantColumns+" FROM grants WHERE worker_id = ? ORDER BY priority, bot_id", workerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	grants := make([]workerGrant, 0)
	for rows.Next() {
		grant, err := scanGrant(rows)
		if err != nil {
			return nil, err
		}
		grants = append(grants, grant)
	}
	return grants, rows.Err()
}

func (r *repository) hasWorker(ctx context.Context, worker workerIdentity) (bool, error) {
	var found bool
	err := r.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM workers WHERE id = ? AND api_token_hash = ? AND enabled = 1)`,
		worker.id, worker.tokenHash).Scan(&found)
	return found, err
}

func (r *repository) loadIdempotency(ctx context.Context, key activeDeliveryKey) (json.RawMessage, error) {
	var value string
	err := r.db.QueryRowContext(ctx, `SELECT d.response_json FROM outbound_idempotency AS d
		JOIN workers AS w ON w.id = d.worker_id
		WHERE d.worker_id = ? AND w.created_at = ? AND d.idempotency_key = ? AND d.created_at >= ?`,
		key.worker, key.workerCreatedAt, key.key, time.Now().Add(-eventRetention).UnixMilli()).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return json.RawMessage(value), err
}

func (r *repository) saveIdempotency(ctx context.Context, key activeDeliveryKey, value []byte, completed time.Time) error {
	// A Worker recreated under the same ID must never inherit results queued by its predecessor.
	_, err := r.db.ExecContext(ctx, `INSERT INTO outbound_idempotency(worker_id, idempotency_key, response_json, created_at)
		SELECT id, ?, ?, ? FROM workers WHERE id = ? AND created_at = ?
		ON CONFLICT(worker_id, idempotency_key) DO UPDATE SET response_json = excluded.response_json, created_at = excluded.created_at`,
		key.key, string(value), completed.UnixMilli(), key.worker, key.workerCreatedAt)
	return err
}

type replyStreamState struct {
	ID        string `json:"id,omitempty"`
	NextIndex int    `json:"nextIndex"`
	Seq       int    `json:"seq"`
	Status    string `json:"status"`
	Format    string `json:"format"`
}

type savedReplyState struct {
	sent, maximum int
	delivered     bool
	stream        *replyStreamState
	expiresAt     int64
}

func (r *repository) loadReplyState(ctx context.Context, session string) (savedReplyState, error) {
	var state savedReplyState
	var stream sql.NullString
	err := r.db.QueryRowContext(ctx, `SELECT sent_count, max_messages, has_delivered, stream_json, expires_at
		FROM reply_sessions WHERE session_id = ? AND expires_at > ?`, session, time.Now().UnixMilli()).
		Scan(&state.sent, &state.maximum, &state.delivered, &stream, &state.expiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return state, nil
	}
	if err == nil && stream.Valid {
		err = json.Unmarshal([]byte(stream.String), &state.stream)
	}
	return state, err
}

func (r *repository) saveReplyState(ctx context.Context, session string, state savedReplyState) error {
	stream, err := json.Marshal(state.stream)
	if err != nil {
		return err
	}
	_, err = r.db.ExecContext(ctx, `INSERT INTO reply_sessions
		(session_id, sent_count, max_messages, has_delivered, stream_json, expires_at, updated_at)
		VALUES(?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET
			sent_count = MAX(reply_sessions.sent_count, excluded.sent_count),
			max_messages = MAX(reply_sessions.max_messages, excluded.max_messages),
			has_delivered = MAX(reply_sessions.has_delivered, excluded.has_delivered),
			stream_json = excluded.stream_json,
			expires_at = MAX(reply_sessions.expires_at, excluded.expires_at),
			updated_at = excluded.updated_at`,
		session, state.sent, state.maximum, state.delivered, string(stream), state.expiresAt, time.Now().UnixMilli())
	return err
}

func (r *repository) claimEvent(ctx context.Context, botID, eventID string) (bool, error) {
	now := time.Now()
	result, err := r.db.ExecContext(ctx, `INSERT INTO webhook_events(bot_id, event_id, received_at) VALUES(?, ?, ?)
		ON CONFLICT(bot_id, event_id) DO UPDATE SET received_at = excluded.received_at WHERE webhook_events.received_at < ?`,
		botID, eventID, now.UnixMilli(), now.Add(-eventRetention).UnixMilli())
	if err != nil {
		return false, err
	}
	changes, err := result.RowsAffected()
	return changes == 1, err
}

func (r *repository) pruneState(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			// Lookups apply their own expiry, so janitorial failures can be retried on the next tick.
			cutoff, millis := now.Add(-eventRetention).UnixMilli(), now.UnixMilli()
			_, _ = r.db.ExecContext(ctx, "DELETE FROM webhook_events WHERE received_at < ?", cutoff)
			_, _ = r.db.ExecContext(ctx, "DELETE FROM outbound_idempotency WHERE created_at < ?", cutoff)
			_, _ = r.db.ExecContext(ctx, "DELETE FROM reply_sessions WHERE expires_at <= ?", millis)
			_, _ = r.db.ExecContext(ctx, "DELETE FROM callback_routes WHERE expires_at <= ?", millis)
			_, _ = r.db.ExecContext(ctx, "DELETE FROM worker_alert_bind_codes WHERE expires_at <= ?", millis)
			_, _ = r.db.ExecContext(ctx, "DELETE FROM qq_media_files WHERE expires_at <= ?", millis)
			_, _ = r.db.ExecContext(ctx, "DELETE FROM admin_sessions WHERE expires_at <= ?", millis)
			_, _ = r.db.ExecContext(ctx, "UPDATE workers SET previous_signing_secret_enc = NULL, previous_signing_until = 0 WHERE previous_signing_until > 0 AND previous_signing_until <= ?", millis)
		}
	}
}

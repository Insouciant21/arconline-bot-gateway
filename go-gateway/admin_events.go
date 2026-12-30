package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"
)

type adminSubscriber struct {
	key  string
	done chan struct{}
}

type adminHub struct {
	mu      sync.Mutex
	subs    map[*adminSubscriber]bool
	revoked map[string]time.Time
	version int64
	reason  string
	signal  chan struct{}
}

func (h *adminHub) changed(reason string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.version++
	h.reason = reason
	if h.signal != nil {
		close(h.signal)
	}
	h.signal = make(chan struct{})
}

func (h *adminHub) cursor() (int64, string, <-chan struct{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.signal == nil {
		h.signal = make(chan struct{})
	}
	return h.version, h.reason, h.signal
}

func (h *adminHub) subscribe(key string) *adminSubscriber {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.subs) >= 32 || h.revoked[key].After(time.Now()) {
		return nil
	}
	if h.subs == nil {
		h.subs = make(map[*adminSubscriber]bool)
	}
	sub := &adminSubscriber{key: key, done: make(chan struct{})}
	h.subs[sub] = true
	return sub
}

func (h *adminHub) remove(sub *adminSubscriber) {
	h.mu.Lock()
	delete(h.subs, sub)
	h.mu.Unlock()
}

func (h *adminHub) revoke(key string, expiry time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.subs {
		if sub.key == key {
			close(sub.done)
			delete(h.subs, sub)
		}
	}
	now := time.Now()
	if !expiry.After(now) {
		return
	}
	if h.revoked == nil {
		h.revoked = make(map[string]time.Time)
	}
	for key, until := range h.revoked {
		if !until.After(now) {
			delete(h.revoked, key)
		}
	}
	if len(h.revoked) >= 1000 {
		for key := range h.revoked {
			delete(h.revoked, key)
			break
		}
	}
	h.revoked[key] = expiry
}

func (h *adminHub) revokedSession(key string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.revoked[key].After(time.Now())
}

func (g *gateway) adminSnapshot(ctx context.Context, version int64, reason string) ([]byte, error) {
	tx, err := g.repo.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	bots, err := queryBots(ctx, tx)
	if err != nil {
		return nil, err
	}
	workers, err := queryWorkers(ctx, tx)
	if err != nil {
		return nil, err
	}
	grants, err := queryGrants(ctx, tx)
	if err != nil {
		return nil, err
	}
	// Runtime views take the health lock. Release the SQLite connection first.
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]any{"type": "snapshot", "version": version, "reason": reason,
		"bots": publicRecords(bots, g.adminBotView), "workers": publicRecords(workers, g.adminWorkerView), "grants": publicRecords(grants, publicGrant)})
}

func (g *gateway) adminStillAuthorized(ctx context.Context, auth adminAuth) bool {
	if auth.kind == "bearer" {
		return true
	}
	if !auth.expires.After(time.Now()) {
		return false
	}
	if auth.kind == "access" {
		return !g.admin.hub.revokedSession(auth.key)
	}
	var valid bool
	return g.repo.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at > ?)",
		auth.key[len("session:"):], time.Now().UnixMilli()).Scan(&valid) == nil && valid
}

func (g *gateway) adminEvents(w http.ResponseWriter, r *http.Request, auth adminAuth) {
	if !g.validOrigin(r) {
		adminError(w, 403, "Invalid origin")
		return
	}
	ctx := r.Context()
	if !g.adminStillAuthorized(ctx, auth) {
		if g.admin.access != nil {
			g.accessFailure(w, r, "AUTH_REQUIRED")
		} else {
			adminError(w, 401, "Unauthorized")
		}
		return
	}
	hub := &g.admin.hub
	sub := hub.subscribe(auth.key)
	if sub == nil {
		w.Header().Set("Retry-After", "5")
		adminError(w, 429, "Too many active event streams")
		return
	}
	defer hub.remove(sub)
	version, _, changed := hub.cursor()
	snapshot, err := g.adminSnapshot(ctx, version, "initial")
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-store, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	controller := http.NewResponseController(w)
	write := func(frame string) bool {
		if !g.adminStillAuthorized(ctx, auth) {
			return false
		}
		_ = controller.SetWriteDeadline(time.Now().Add(5 * time.Second))
		_, err := fmt.Fprint(w, frame)
		return err == nil && controller.Flush() == nil
	}
	send := func(version int64, raw []byte) bool {
		return write(fmt.Sprintf("event: snapshot\nid: %d\ndata: %s\n\n", version, raw))
	}
	if !send(version, snapshot) {
		return
	}
	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()
	var expiry <-chan time.Time
	if !auth.expires.IsZero() {
		timer := time.NewTimer(time.Until(auth.expires))
		defer timer.Stop()
		expiry = timer.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-sub.done:
			return
		case <-expiry:
			return
		case <-g.stopNotices:
			return
		case <-changed:
			var reason string
			version, reason, changed = hub.cursor()
			snapshot, err := g.adminSnapshot(ctx, version, reason)
			if err != nil || !send(version, snapshot) {
				return
			}
		case <-heartbeat.C:
			if !write(": ping\n\n") {
				return
			}
		}
	}
}

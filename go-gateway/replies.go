package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"sync"
	"time"
)

type sessionGate struct {
	token chan struct{}
	users int
}

type sessionGates struct {
	mu          sync.Mutex
	gates       map[string]*sessionGate
	activity    map[string]*replyAttempts
	unpersisted map[string]savedReplyState
}

// The caller holds the session gate, so a reply cannot overtake a failed save.
func (g *gateway) flushReplyState(ctx context.Context, session string) error {
	g.replies.mu.Lock()
	state, pending := g.replies.unpersisted[session]
	g.replies.mu.Unlock()
	if !pending {
		return nil
	}
	if state.expiresAt > time.Now().UnixMilli() {
		if err := g.repo.saveReplyState(ctx, session, state); err != nil {
			return err
		}
	}
	g.replies.mu.Lock()
	delete(g.replies.unpersisted, session)
	g.replies.mu.Unlock()
	return nil
}

func (g *gateway) flushReplyStates(ctx context.Context) error {
	g.replies.mu.Lock()
	sessions := make([]string, 0, len(g.replies.unpersisted))
	for session := range g.replies.unpersisted {
		sessions = append(sessions, session)
	}
	g.replies.mu.Unlock()
	var failures error
	for _, session := range sessions {
		release, ok := g.replies.acquire(ctx, session)
		if !ok {
			return errors.Join(failures, ctx.Err())
		}
		err := g.flushReplyState(ctx, session)
		release()
		failures = errors.Join(failures, err)
	}
	return failures
}

func (s *sessionGates) acquire(ctx context.Context, id string) (release func(), ok bool) {
	s.mu.Lock()
	if s.gates == nil {
		s.gates = make(map[string]*sessionGate)
	}
	gate := s.gates[id]
	if gate == nil {
		gate = &sessionGate{token: make(chan struct{}, 1)}
		s.gates[id] = gate
	}
	gate.users++
	s.mu.Unlock()

	drop := func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if gate.users--; gate.users == 0 {
			delete(s.gates, id)
		}
	}
	select {
	case gate.token <- struct{}{}:
		return func() { <-gate.token; drop() }, true
	case <-ctx.Done():
		drop()
		return nil, false
	}
}

func (g *gateway) reply(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Minute)
	defer cancel()
	r = r.WithContext(ctx)
	stopBody := timeStage(r.Context(), "read_body")
	body, result := readWireBody(w, r)
	stopBody()
	if result.status != 0 {
		result.write(w)
		return
	}
	token, valid := verifyReplyToken(g.signingKey, jsTrim(body.text("replyToken")))
	if !valid {
		errorResult(401, "INVALID_REPLY_TOKEN", "Invalid or expired replyToken").write(w)
		return
	}
	if token.WorkerID != worker.id {
		errorResult(403, "FORBIDDEN", "replyToken does not belong to this worker").write(w)
		return
	}
	tagRequest(ctx, token.BotID, worker.id, token.Platform, token.Scene)
	tagTrace(ctx, token.TraceID)
	message := normalizeMessage(body.object("message"))
	if message == nil {
		errorResult(400, "INVALID_MESSAGE", "Invalid outbound message payload").write(w)
		return
	}
	delivery := body.text("delivery")
	if body.has("delivery") && delivery != "private" {
		errorResult(400, "INVALID_TARGET", "Invalid reply delivery").write(w)
		return
	}
	bot, err := g.repo.bot(ctx, token.BotID)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (!bot.enabled || bot.platform != token.Platform) {
		errorResult(404, "BOT_UNAVAILABLE", "Target bot is unavailable").write(w)
		return
	}
	if err != nil {
		errorResult(503, "DATABASE_UNAVAILABLE", "Could not load bot").write(w)
		return
	}
	grant, err := g.repo.grant(ctx, token.BotID, worker.id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		errorResult(503, "DATABASE_UNAVAILABLE", "Could not load grant").write(w)
		return
	}
	if !grant.enabled {
		errorResult(403, "GRANT_REVOKED", "Worker grant for this bot was revoked").write(w)
		return
	}
	if grant.inboundMode == "disabled" || !oneOf(token.Scene, grant.allowedScenes...) {
		errorResult(403, "SCENE_FORBIDDEN", "Reply scene is no longer permitted by grant").write(w)
		return
	}
	if token.CanReply != nil || delivery == "private" &&
		(bot.platform != "qq" || token.Scene != "group" || token.PrivateReplyUser == "" || !oneOf("c2c", grant.allowedScenes...)) {
		errorResult(403, "SCENE_FORBIDDEN", "This event does not authorize the requested reply target").write(w)
		return
	}
	fingerprint := wireObject{property("op", "reply"), property("sessionId", token.SessionID), property("message", message)}
	if delivery != "" {
		fingerprint.set("delivery", delivery)
	}
	g.idempotent(r, worker, fingerprint, func() apiResponse {
		return g.sendReply(ctx, worker, token, message, delivery, true)
	}).write(w)
}

func (g *gateway) sendReply(ctx context.Context, worker workerIdentity, p replyToken, message wireObject, delivery string, realReply bool) (response apiResponse) {
	var done func(apiResponse)
	if realReply {
		done = g.replies.startRealReply(p, message.text("type") != "typing")
	}
	stopLock := timeStage(ctx, "session_lock")
	release, ok := g.replies.acquire(ctx, p.SessionID)
	stopLock()
	if !ok {
		response = rejected("Reply could not start before its deadline", true).response(p.Platform)
		if done != nil {
			done(response)
		}
		return response
	}
	defer func() {
		if done != nil {
			done(response)
		}
		release()
	}()
	if p.ExpiresAt <= time.Now().UnixMilli() || p.CanReply != nil {
		return errorResult(403, "SCENE_FORBIDDEN", "Reply has expired or is unavailable for this event")
	}
	bot, err := g.repo.bot(ctx, p.BotID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return rejected("Could not load reply bot", true).response(p.Platform)
	}
	if !bot.enabled || bot.platform != p.Platform {
		return errorResult(403, "SCENE_FORBIDDEN", "Grant or bot for this reply is no longer enabled")
	}
	target := deliveryTarget{scene: p.Scene, conversation: p.ConversationID, eventID: p.EventID, thread: p.ThreadID}
	if p.EventID == "" {
		target.replyTo = p.ReplyTo
	}
	if delivery == "private" {
		if bot.platform != "qq" || p.Scene != "group" || p.PrivateReplyUser == "" {
			return errorResult(403, "SCENE_FORBIDDEN", "This event does not authorize the requested reply target")
		}
		target.scene, target.conversation = "c2c", p.PrivateReplyUser
	}
	allowed := func(grant workerGrant) bool {
		return grant.inboundMode != "disabled" && oneOf(p.Scene, grant.allowedScenes...) && oneOf(target.scene, grant.allowedScenes...)
	}
	if denied := g.authorizeDelivery(ctx, worker, bot, allowed); denied.status != 0 {
		return denied
	}
	kind := message.text("type")
	if bot.platform == "qq" && kind == "mediaGroup" {
		return rejected("Photo albums require a Telegram bot", false).response("qq")
	}
	stopState := timeStage(ctx, "reply_state")
	if err := g.flushReplyState(ctx, p.SessionID); err != nil {
		stopState()
		return rejected("Could not persist the previous reply state", true).response(bot.platform)
	}
	state, err := g.repo.loadReplyState(ctx, p.SessionID)
	stopState()
	if err != nil {
		return rejected("Could not read reply session", true).response(bot.platform)
	}
	state.maximum = max(state.maximum, p.MaxMessages)
	state.expiresAt = max(state.expiresAt, p.ExpiresAt)
	previous := state.stream
	if previous != nil && previous.Status == "sending" {
		state.sent = max(state.sent, previous.Seq)
	}
	if !realReply {
		wait, unconfirmed := g.replies.noticeStatus(p.SessionID)
		if unconfirmed || state.delivered || state.sent >= state.maximum || previous != nil && previous.Status == "sending" {
			return successResult(map[string]any{"ok": true, "seq": state.sent, "noticeSkipped": true})
		}
		if wait != nil {
			return apiResponse{status: http.StatusOK, noticeWait: wait}
		}
	}
	count := messageCount(message)
	if plan := g.platforms[bot.platform].planText; plan != nil {
		target.textParts = plan(message)
		count = max(count, len(target.textParts))
	}
	if kind == "typing" && bot.platform == "telegram" {
		count = 0
	}
	if state.sent+count > state.maximum {
		return errorResult(429, "REPLY_LIMIT_EXCEEDED", "Reply message limit exceeded (max "+strconv.Itoa(state.maximum)+")")
	}
	target.seq = state.sent + 1
	if kind == "stream" {
		if bot.platform != "qq" || p.Scene != "c2c" || delivery == "private" || p.EventID != "" {
			return rejected("Streaming requires a QQ direct-chat message reply", false).response(bot.platform)
		}
		format, index := message.text("format"), int(message.number("index"))
		if format == "" {
			format = "markdown"
		}
		if previous == nil && index != 0 || previous != nil &&
			(previous.Status != "active" || previous.Format != format || previous.NextIndex != index) {
			return errorResult(409, "STREAM_CONFLICT", "Unexpected stream frame index, format, or stream state")
		}
		if previous != nil {
			target.seq, target.streamID = previous.Seq, previous.ID
		}
		state.stream = &replyStreamState{Seq: target.seq, Format: format, NextIndex: index + 1, Status: "sending"}
		if err := g.repo.saveReplyState(ctx, p.SessionID, state); err != nil {
			return rejected("Could not reserve the QQ stream frame", true).response(bot.platform)
		}
	}

	result := g.deliver(ctx, worker, bot, target, message, allowed)
	if result.status == http.StatusOK || result.unknown {
		if result.consumed > 0 {
			count = result.consumed
		}
		state.sent += count
	}
	if result.status == http.StatusOK {
		state.delivered = state.delivered || realReply && kind != "typing"
		output := result.body.(map[string]any)
		output["seq"] = target.seq
		if kind == "stream" {
			state.stream.ID, _ = output["messageId"].(string)
			state.stream.Status = "active"
			if message.flag("final") {
				state.stream.Status = "closed"
			}
		}
	} else if kind == "stream" {
		if result.unknown {
			state.stream.Status = "closed"
		} else {
			state.stream = previous
		}
	}
	if result.status == http.StatusOK || result.unknown || kind == "stream" {
		saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		err := g.repo.saveReplyState(saveCtx, p.SessionID, state)
		cancel()
		if err != nil {
			g.replies.mu.Lock()
			if g.replies.unpersisted == nil {
				g.replies.unpersisted = make(map[string]savedReplyState)
			}
			g.replies.unpersisted[p.SessionID] = state
			g.replies.mu.Unlock()
			return (&deliveryError{message: "Could not persist reply delivery result", unknown: true}).response(bot.platform)
		}
	}
	return result
}

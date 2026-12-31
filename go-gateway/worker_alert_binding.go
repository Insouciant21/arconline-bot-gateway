package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const workerAlertBindCommand = "/bind_alerts"

var workerAlertBindCode = regexp.MustCompile(`^[a-f0-9]{16}$`)

func workerAlertScene(scene string) bool {
	return oneOf(scene, "c2c", "group")
}

func (g *gateway) adminIssueWorkerAlertCode(w http.ResponseWriter, r *http.Request) {
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	scene := body.text("scene")
	if !workerAlertScene(scene) {
		adminError(w, 400, "请选择接收告警的私聊或群聊")
		return
	}
	ctx := r.Context()
	bot, err := g.repo.bot(ctx, r.PathValue("id"))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	if !bot.enabled {
		adminError(w, 409, "请先启用要配对的 Bot")
		return
	}
	code, expiry := randomHex(8), time.Now().Add(10*time.Minute)
	var saved int64
	err = g.repo.db.QueryRowContext(ctx, `INSERT INTO worker_alert_bind_codes
		(bot_id, code_hash, credentials_hash, scene, expires_at)
		SELECT id, ?, ?, ?, ? FROM bots WHERE id = ? AND enabled = 1 AND created_at = ? AND credentials_enc = ?
		ON CONFLICT(bot_id) DO UPDATE SET code_hash = excluded.code_hash, credentials_hash = excluded.credentials_hash,
			scene = excluded.scene, expires_at = excluded.expires_at, target_id = NULL
		RETURNING expires_at`, sha256Hex(code), sha256Hex(bot.credentials), scene, expiry.UnixMilli(), bot.id, bot.createdAt, bot.credentials).Scan(&saved)
	if err != nil {
		adminDBError(w, err, "Bot configuration changed")
		return
	}
	writeJSON(w, 201, map[string]string{"code": code, "expiresAt": time.UnixMilli(saved).UTC().Format(apiTimeLayout)})
}

func (g *gateway) confirmWorkerAlertCode(ctx context.Context, bot botRecord, event inboundEvent) {
	now := time.Now()
	if event.noReply || !event.expiresAt.IsZero() && !event.expiresAt.After(now) {
		return
	}
	tagRequest(ctx, bot.id, workerAlertID, bot.platform, event.scene)
	_, args := splitToken(event.text)
	code := strings.ToLower(args)
	if !workerAlertBindCode.MatchString(code) {
		g.directReply(ctx, bot, event, "请在管理台「可见性」生成告警绑定指令，再在此会话发送 "+workerAlertBindCommand+" <配对码>。", nil)
		return
	}
	if !validWorkerAlertChat(bot.platform, event.scene, event.conversation) {
		return
	}
	var targetID string
	err := g.repo.db.QueryRowContext(ctx, `UPDATE worker_alert_bind_codes SET target_id = ?
		WHERE bot_id = ? AND code_hash = ? AND credentials_hash = ? AND scene = ? AND expires_at > ?
			AND (target_id IS NULL OR target_id = ?)
			AND EXISTS (SELECT 1 FROM bots WHERE id = ? AND enabled = 1 AND created_at = ? AND credentials_enc = ?)
		RETURNING target_id`, event.conversation, bot.id, sha256Hex(code), sha256Hex(bot.credentials), event.scene, now.UnixMilli(),
		event.conversation, bot.id, bot.createdAt, bot.credentials).Scan(&targetID)
	if errors.Is(err, sql.ErrNoRows) {
		g.directReply(ctx, bot, event, "配对码无效、已过期或已在其他会话使用。请核对 Bot 与接收场景，再生成指令。", nil)
		return
	}
	if err != nil {
		tagCode(ctx, "ALERT_BIND_DATABASE_FAILURE", "error")
		g.directReply(ctx, bot, event, "暂时无法确认告警会话，请稍后重试。", nil)
		return
	}
	g.directReply(ctx, bot, event, "已确认当前会话。请回到管理台「可见性」，开启主动推送并保存告警规则。", nil)
}

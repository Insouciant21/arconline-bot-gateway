package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// The colon reserves this ID outside the namespace of registered Workers.
const workerAlertID = "system:worker-alerts"

type workerAlertTarget struct {
	Scene    string `json:"scene"`
	TargetID string `json:"targetId"`
}

type workerAlertGrant struct {
	workerAlertTarget
	botID, createdAt, updatedAt string
	enabled, allowProactive     bool
}

const workerAlertGrantColumns = "bot_id, scene, target_id, enabled, allow_proactive, created_at, updated_at"

func scanWorkerAlertGrant(row rowScanner) (workerAlertGrant, error) {
	var grant workerAlertGrant
	err := row.Scan(&grant.botID, &grant.Scene, &grant.TargetID, &grant.enabled, &grant.allowProactive, &grant.createdAt, &grant.updatedAt)
	return grant, err
}

func (g *gateway) adminWorkerViews(workers []workerRecord) []map[string]any {
	views := publicRecords(workers, g.adminWorkerView)
	return append(views, map[string]any{
		"id": workerAlertID, "name": "网关告警", "description": "Worker 连续巡检失败与恢复通知。在「可见性」配置接收会话。",
		"endpointUrl": nil, "manifest": nil, "enabled": true, "builtIn": true,
		"createdAt": "1970-01-01T00:00:00.000Z", "updatedAt": "1970-01-01T00:00:00.000Z",
	})
}

func publicWorkerAlertGrant(grant workerAlertGrant) map[string]any {
	view := publicGrant(workerGrant{botID: grant.botID, workerID: workerAlertID, enabled: grant.enabled,
		inboundMode: "disabled", allowedScenes: []string{}, allowProactive: grant.allowProactive,
		proactiveScenes: []string{grant.Scene}, priority: 100, createdAt: grant.createdAt, updatedAt: grant.updatedAt})
	view["alertTarget"] = grant.workerAlertTarget
	return view
}

func queryAdminGrants(ctx context.Context, db sqlQueryer) ([]map[string]any, error) {
	grants, err := queryGrants(ctx, db)
	if err != nil {
		return nil, err
	}
	alerts, err := queryRecords(ctx, db, "SELECT "+workerAlertGrantColumns+" FROM worker_alert_grants ORDER BY bot_id", scanWorkerAlertGrant)
	if err != nil {
		return nil, err
	}
	views := publicRecords(grants, publicGrant)
	for _, grant := range alerts {
		views = append(views, publicWorkerAlertGrant(grant))
	}
	return views, nil
}

func (g *gateway) adminPutWorkerAlertGrant(w http.ResponseWriter, r *http.Request, bot botRecord) {
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	target := body.object("alertTarget")
	scene, targetID := target.text("scene"), jsTrim(target.text("targetId"))
	bindWithCode := body.has("bindingCode")
	code := strings.ToLower(jsTrim(body.text("bindingCode")))
	if bindWithCode && (!workerAlertBindCode.MatchString(code) || body.has("alertTarget")) {
		adminError(w, 400, "请使用有效的配对码")
		return
	}
	if !bindWithCode && !validWorkerAlertChat(bot.platform, scene, targetID) {
		adminError(w, 400, "请选择私聊或群聊，并填写对应的 QQ OpenID 或 Telegram Chat ID")
		return
	}
	ctx := r.Context()
	tx, err := g.repo.db.BeginTx(ctx, nil)
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	defer tx.Rollback()
	now := time.Now().UTC()
	if bindWithCode {
		err := tx.QueryRowContext(ctx, `DELETE FROM worker_alert_bind_codes
			WHERE bot_id = ? AND code_hash = ? AND credentials_hash = ? AND target_id IS NOT NULL AND expires_at > ?
				AND EXISTS (SELECT 1 FROM bots WHERE id = ? AND enabled = 1 AND created_at = ? AND credentials_enc = ?)
			RETURNING scene, target_id`, bot.id, sha256Hex(code), sha256Hex(bot.credentials), now.UnixMilli(),
			bot.id, bot.createdAt, bot.credentials).Scan(&scene, &targetID)
		if errors.Is(err, sql.ErrNoRows) {
			adminError(w, 409, "请在目标会话发送当前绑定指令并收到确认，过期后可重新生成")
			return
		}
		if err != nil {
			adminDBError(w, err, "")
			return
		}
	}
	stamp := now.Format(apiTimeLayout)
	grant, err := scanWorkerAlertGrant(tx.QueryRowContext(ctx, `INSERT INTO worker_alert_grants
		(bot_id, scene, target_id, enabled, allow_proactive, created_at, updated_at)
		SELECT id, ?, ?, ?, ?, ?, ? FROM bots WHERE id = ? AND created_at = ?
		ON CONFLICT(bot_id) DO UPDATE SET
			scene = excluded.scene, target_id = excluded.target_id, enabled = excluded.enabled,
			allow_proactive = excluded.allow_proactive, updated_at = excluded.updated_at
		RETURNING `+workerAlertGrantColumns, scene, targetID, boolOr(body, "enabled", true), body.flag("allowProactive"), stamp, stamp, bot.id, bot.createdAt))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	if err := tx.Commit(); err != nil {
		adminDBError(w, err, "")
		return
	}
	g.adminChanged("grants")
	writeJSON(w, 200, map[string]any{"grant": publicWorkerAlertGrant(grant)})
}

func validWorkerAlertChat(platform, scene, targetID string) bool {
	if !workerAlertScene(scene) {
		return false
	}
	if platform == "qq" {
		return qqGroupID.MatchString(targetID)
	}
	if platform != "telegram" || !telegramNumericID.MatchString(targetID) {
		return false
	}
	id, err := strconv.ParseInt(targetID, 10, 64)
	return err == nil && id > -(1<<53) && id < 1<<53 &&
		(scene == "c2c" && id > 0 || scene == "group" && id < 0 && id != -1_000_000_000_000)
}

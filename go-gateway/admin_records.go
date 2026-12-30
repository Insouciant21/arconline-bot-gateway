package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"
)

type sqlQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func queryRecords[T any](ctx context.Context, db sqlQueryer, query string, scan func(rowScanner) (T, error), args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	records := []T{}
	for rows.Next() {
		record, err := scan(rows)
		if err != nil {
			return nil, err
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

const botColumns = "id, platform, label, credentials_enc, enabled, created_at, updated_at"

func queryBots(ctx context.Context, db sqlQueryer) ([]botRecord, error) {
	return queryRecords(ctx, db, "SELECT "+botColumns+" FROM bots ORDER BY created_at, id", scanBot)
}

func queryWorkers(ctx context.Context, db sqlQueryer) ([]workerRecord, error) {
	return queryRecords(ctx, db, "SELECT "+workerColumns+" FROM workers ORDER BY created_at, id", scanWorker)
}

func queryGrants(ctx context.Context, db sqlQueryer) ([]workerGrant, error) {
	return queryRecords(ctx, db, "SELECT "+grantColumns+" FROM grants ORDER BY priority, bot_id, worker_id", scanGrant)
}

func (r *repository) publicBot(bot botRecord) map[string]any {
	meta := map[string]any{}
	switch bot.platform {
	case "qq":
		if cred, err := r.credentials(bot.credentials); err == nil {
			meta["appId"] = cred.AppID
			if len(cred.ExtendedReplyGroups) > 0 {
				meta["extendedReplyGroups"] = cred.ExtendedReplyGroups
			}
			if cred.UseWebSocket {
				meta["useWebSocket"] = true
			}
			if cred.WebSocketIntents != 0 {
				meta["webSocketIntents"] = cred.WebSocketIntents
			}
		}
	case "telegram":
		if cred, ok := r.telegramCredentials(bot); ok && cred.BotUsername != "" {
			meta["botUsername"] = cred.BotUsername
		}
	}
	return map[string]any{"id": bot.id, "platform": bot.platform, "label": bot.label, "meta": meta,
		"enabled": bot.enabled, "createdAt": bot.createdAt, "updatedAt": bot.updatedAt}
}

func publicWorker(worker workerRecord) map[string]any {
	view := map[string]any{"id": worker.id, "name": worker.name, "description": worker.description, "endpointUrl": worker.endpoint,
		"enabled": worker.enabled, "manifest": worker.manifest, "createdAt": worker.createdAt, "updatedAt": worker.updatedAt}
	if worker.previousSigningUntil > time.Now().UnixMilli() {
		view["signingOverlapUntil"] = time.UnixMilli(worker.previousSigningUntil).UTC().Format(apiTimeLayout)
	}
	return view
}

func publicGrant(grant workerGrant) map[string]any {
	return map[string]any{"botId": grant.botID, "workerId": grant.workerID, "enabled": grant.enabled,
		"inboundMode": grant.inboundMode, "commandPrefix": grant.commandPrefix, "exposeAliases": grant.exposeAliases,
		"allowedScenes": grant.allowedScenes, "allowProactive": grant.allowProactive, "allowManage": grant.allowManage,
		"proactiveScenes": grant.proactiveScenes, "priority": grant.priority, "createdAt": grant.createdAt, "updatedAt": grant.updatedAt}
}

func publicRecords[T any](items []T, view func(T) map[string]any) []map[string]any {
	result := make([]map[string]any, 0, len(items))
	for _, item := range items {
		result = append(result, view(item))
	}
	return result
}

func adminReadBody(w http.ResponseWriter, r *http.Request) (wireObject, bool) {
	body, result := readWireBody(w, r)
	if result.status != 0 || body == nil {
		adminError(w, 400, "Invalid JSON")
		return nil, false
	}
	return body, true
}

func adminDBError(w http.ResponseWriter, err error, notFound string) {
	if errors.Is(err, sql.ErrNoRows) && notFound != "" {
		adminError(w, 404, notFound)
	} else {
		adminError(w, 503, "Admin database is temporarily unavailable")
	}
}

func boolOr(body wireObject, name string, fallback bool) bool {
	value, ok := body.get(name).(bool)
	if !ok {
		return fallback
	}
	return value
}

func (g *gateway) adminChanged(reason string) {
	if reason == "bots" {
		g.refreshSockets()
	}
	g.admin.hub.changed(reason)
}

func (g *gateway) adminListBots(w http.ResponseWriter, r *http.Request) {
	bots, err := g.repo.bots(r.Context())
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	writeJSON(w, 200, map[string]any{"bots": publicRecords(bots, g.adminBotView)})
}

func (g *gateway) adminListWorkers(w http.ResponseWriter, r *http.Request) {
	workers, err := queryWorkers(r.Context(), g.repo.db)
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	writeJSON(w, 200, map[string]any{"workers": g.adminWorkerViews(workers)})
}

func (g *gateway) adminListGrants(w http.ResponseWriter, r *http.Request) {
	grants, err := queryAdminGrants(r.Context(), g.repo.db)
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	writeJSON(w, 200, map[string]any{"grants": grants})
}

func (g *gateway) adminRoutesPreview(w http.ResponseWriter, r *http.Request) {
	bot, err := g.repo.bot(r.Context(), r.PathValue("id"))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	table, err := g.routingTable(r.Context(), bot.id)
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	writeJSON(w, 200, table.preview(bot.platform, allScenes))
}

func (g *gateway) adminDelete(w http.ResponseWriter, r *http.Request, reason, query, notFound string, args ...any) {
	if oneOf(reason, "workers", "bots") {
		var createdAt string
		id := args[0].(string)
		g.health.mu.Lock()
		err := g.repo.db.QueryRowContext(r.Context(), query+" RETURNING created_at", args...).Scan(&createdAt)
		if err == nil && reason == "workers" {
			delete(g.health.workers, id)
			g.alerts.forget(alertKey{kind: "worker_health", target: id, instance: createdAt})
			g.alerts.forget(alertKey{kind: "worker_delivery", target: id, instance: createdAt})
		} else if err == nil {
			g.alerts.forget(alertKey{kind: "platform_auth", target: id, instance: createdAt})
		}
		g.health.mu.Unlock()
		if err != nil {
			adminDBError(w, err, notFound)
			return
		}
		g.adminChanged(reason)
		adminOK(w)
		return
	}
	resp, err := g.repo.db.ExecContext(r.Context(), query, args...)
	if err != nil {
		adminDBError(w, err, notFound)
		return
	}
	n, err := resp.RowsAffected()
	if err != nil || n == 0 {
		adminError(w, 404, notFound)
		return
	}
	g.adminChanged(reason)
	adminOK(w)
}

func adminScenes(body wireObject, key string, fallback []string) []string {
	items, ok := body.get(key).([]any)
	if !ok {
		return fallback
	}
	scenes := []string{}
	for _, scene := range stringArray(items) {
		if validScene(scene) && !oneOf(scene, scenes...) {
			scenes = append(scenes, scene)
		}
	}
	return scenes
}

func supportsScenes(platform string, scenes []string) bool {
	for _, scene := range scenes {
		if !platformScene(platform, scene) {
			return false
		}
	}
	return true
}

func (g *gateway) adminPutGrant(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	bot, err := g.repo.bot(ctx, r.PathValue("botId"))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	workerID := r.PathValue("workerId")
	if workerID == workerAlertID {
		g.adminPutWorkerAlertGrant(w, r, bot)
		return
	}
	if _, err := g.repo.workerByID(ctx, workerID); err != nil {
		adminDBError(w, err, "Worker not found")
		return
	}
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	mode := firstText(body.text("inboundMode"), "commands")
	if !oneOf(mode, "commands", "default", "exclusive", "disabled") {
		adminError(w, 400, "Invalid inboundMode")
		return
	}
	var prefix *string
	if raw := jsTrim(body.text("commandPrefix")); raw != "" {
		token := commandToken(raw)
		if token == "" {
			adminError(w, 400, "Invalid commandPrefix (expected e.g. /arc)")
			return
		}
		prefix = nullString("/" + token)
	}
	allowed := adminScenes(body, "allowedScenes", []string{"c2c"})
	proactive := adminScenes(body, "proactiveScenes", nil)
	if !body.has("proactiveScenes") {
		proactive = []string{"c2c"}
	}
	allowProactive := body.flag("allowProactive")
	if len(allowed) == 0 || !supportsScenes(bot.platform, allowed) {
		adminError(w, 400, "allowedScenes must include a supported scene")
		return
	}
	if allowProactive && len(proactive) == 0 || !supportsScenes(bot.platform, proactive) {
		adminError(w, 400, "proactiveScenes must include a supported scene when allowProactive is enabled")
		return
	}
	if len(proactive) == 0 {
		proactive = []string{"c2c"}
	}
	priority := int64(100)
	if body.has("priority") {
		priority, ok = safeInteger(body.get("priority"))
		if text, isString := body.get("priority").(string); isString {
			var err error
			priority, err = strconv.ParseInt(jsTrim(text), 10, 64)
			ok = err == nil
		}
		if !ok || priority < 0 || priority > 10000 {
			adminError(w, 400, "priority must be an integer between 0 and 10000")
			return
		}
	}
	allowedJSON, _ := json.Marshal(allowed)
	proactiveJSON, _ := json.Marshal(proactive)
	now := time.Now().UTC().Format(apiTimeLayout)
	var manage any
	if value, ok := body.get("allowManage").(bool); ok {
		manage = value
	}
	saved, err := scanGrant(g.repo.db.QueryRowContext(ctx, `INSERT INTO grants
		(bot_id, worker_id, enabled, inbound_mode, command_prefix, expose_aliases, allowed_scenes_json,
		 allow_proactive, allow_manage, proactive_scenes_json, priority, created_at, updated_at)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT allow_manage FROM grants WHERE bot_id = ? AND worker_id = ?), 0), ?, ?, ?, ?)
		ON CONFLICT(bot_id, worker_id) DO UPDATE SET
			enabled = excluded.enabled, inbound_mode = excluded.inbound_mode, command_prefix = excluded.command_prefix,
			expose_aliases = excluded.expose_aliases, allowed_scenes_json = excluded.allowed_scenes_json,
			allow_proactive = excluded.allow_proactive, allow_manage = excluded.allow_manage, proactive_scenes_json = excluded.proactive_scenes_json,
			priority = excluded.priority, updated_at = excluded.updated_at
		RETURNING `+grantColumns, bot.id, workerID, boolOr(body, "enabled", true), mode, prefix, boolOr(body, "exposeAliases", true), string(allowedJSON),
		allowProactive, manage, bot.id, workerID, string(proactiveJSON), priority, now, now))
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	g.adminChanged("grants")
	writeJSON(w, 200, map[string]any{"grant": publicGrant(saved)})
}

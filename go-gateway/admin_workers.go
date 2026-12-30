package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"
)

func (g *gateway) adminEndpoint(body wireObject) (*string, bool) {
	raw := body.get("endpointUrl")
	if raw == nil {
		return nil, true
	}
	text, ok := raw.(string)
	if !ok {
		return nil, false
	}
	text = jsTrim(text)
	return nullString(text), text == "" || workerURL(text, g.privateWorkers)
}

func adminManifest(raw any) (*string, bool) {
	if raw == nil {
		return nil, true
	}
	manifest := normalizeManifest(wireRecord(raw))
	if manifest == nil {
		return nil, false
	}
	body, err := json.Marshal(manifest)
	return nullString(string(body)), err == nil
}

func (g *gateway) adminCreateWorker(w http.ResponseWriter, r *http.Request) {
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	id, name := jsTrim(body.text("id")), jsTrim(body.text("name"))
	if !recordID.MatchString(id) || name == "" {
		adminError(w, 400, "Invalid worker id or name")
		return
	}
	endpoint, ok := g.adminEndpoint(body)
	if !ok {
		adminError(w, 400, "Invalid endpointUrl (requires public https:// URL)")
		return
	}
	manifest, ok := adminManifest(body.get("manifest"))
	if !ok {
		adminError(w, 400, "Invalid manifest payload")
		return
	}
	token, secret := "gw_wrk_"+randomHex(32), jsTrim(body.text("signingSecret"))
	if secret == "" {
		secret = "gw_sec_" + randomHex(32)
	}
	now := time.Now().UTC().Format(apiTimeLayout)
	worker, err := scanWorker(g.repo.db.QueryRowContext(r.Context(), `INSERT INTO workers
		(id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING `+workerColumns,
		id, name, nullString(jsTrim(body.text("description"))), endpoint, g.repo.encrypt([]byte(secret)), sha256Hex(token), manifest, boolOr(body, "enabled", true), now, now))
	if errors.Is(err, sql.ErrNoRows) {
		adminError(w, 409, "Worker already exists")
		return
	}
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	g.adminChanged("workers")
	writeJSON(w, 201, map[string]any{"worker": publicWorker(worker), "credentials": map[string]string{"apiToken": token, "signingSecret": secret}})
}

func (g *gateway) adminEditWorker(w http.ResponseWriter, r *http.Request) {
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	endpoint, ok := g.adminEndpoint(body)
	if !ok {
		adminError(w, 400, "Invalid endpointUrl (requires public https:// URL)")
		return
	}
	manifest, ok := adminManifest(body.get("manifest"))
	if !ok {
		adminError(w, 400, "Invalid manifest payload")
		return
	}
	var signing *string
	if secret := jsTrim(body.text("signingSecret")); secret != "" {
		signing = nullString(g.repo.encrypt([]byte(secret)))
	}
	var overlap int64
	if body.has("signingOverlapSeconds") {
		var valid bool
		overlap, valid = safeInteger(body.get("signingOverlapSeconds"))
		if !valid || overlap < 0 || overlap > 86400 || signing == nil {
			adminError(w, 400, "signingOverlapSeconds requires a new signingSecret and must be between 0 and 86400")
			return
		}
	}
	now := time.Now().UTC()
	var until int64
	if overlap > 0 {
		until = now.Add(time.Duration(overlap) * time.Second).UnixMilli()
	}
	var enabled any
	if flag, ok := body.get("enabled").(bool); ok {
		enabled = flag
	}
	g.health.mu.Lock()
	worker, err := scanWorker(g.repo.db.QueryRowContext(r.Context(), `UPDATE workers SET
		name = COALESCE(?, name), description = CASE WHEN ? THEN ? ELSE description END,
		endpoint_url = CASE WHEN ? THEN ? ELSE endpoint_url END,
		previous_signing_secret_enc = CASE WHEN ? IS NULL THEN previous_signing_secret_enc WHEN ? > 0 THEN signing_secret_enc ELSE NULL END,
		previous_signing_until = CASE WHEN ? IS NULL THEN previous_signing_until ELSE ? END,
		signing_secret_enc = COALESCE(?, signing_secret_enc),
		manifest_json = CASE WHEN ? THEN ? ELSE manifest_json END, enabled = COALESCE(?, enabled), updated_at = ?
		WHERE id = ? AND (? = 0 OR previous_signing_until <= ?) RETURNING `+workerColumns,
		nullString(jsTrim(body.text("name"))), body.has("description"), nullString(jsTrim(body.text("description"))), body.has("endpointUrl"), endpoint,
		signing, until, signing, until, signing, body.has("manifest"), manifest, enabled, now.Format(apiTimeLayout), r.PathValue("id"), until, now.UnixMilli()))
	if err == nil {
		g.invalidateWorkerCheck(worker.id, worker)
	}
	g.health.mu.Unlock()
	if errors.Is(err, sql.ErrNoRows) && until != 0 {
		if _, lookupErr := g.repo.workerByID(r.Context(), r.PathValue("id")); lookupErr == nil {
			adminError(w, 409, "A signing secret overlap is already active")
			return
		} else if !errors.Is(lookupErr, sql.ErrNoRows) {
			err = lookupErr
		}
	}
	if err != nil {
		adminDBError(w, err, "Worker not found")
		return
	}
	g.adminChanged("workers")
	writeJSON(w, 200, map[string]any{"worker": publicWorker(worker)})
}

func (g *gateway) adminRotateWorker(w http.ResponseWriter, r *http.Request) {
	token := "gw_wrk_" + randomHex(32)
	worker, err := scanWorker(g.repo.db.QueryRowContext(r.Context(), `UPDATE workers SET api_token_hash = ?, updated_at = ? WHERE id = ? RETURNING `+
		workerColumns, sha256Hex(token), time.Now().UTC().Format(apiTimeLayout), r.PathValue("id")))
	if err != nil {
		adminDBError(w, err, "Worker not found")
		return
	}
	g.adminChanged("workers")
	writeJSON(w, 200, map[string]any{"worker": publicWorker(worker), "apiToken": token})
}

func (g *gateway) adminPingWorker(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	worker, err := g.repo.workerByID(ctx, r.PathValue("id"))
	if err != nil {
		adminDBError(w, err, "Worker not found")
		return
	}
	if optionalString(worker.endpoint) == "" {
		writeJSON(w, 400, map[string]any{"ok": false, "message": "该 Worker 未配置 endpointUrl（仅主动推送模式）。"})
		return
	}
	payload, status, latency, err := g.pingWorker(ctx, worker)
	g.recordWorkerCheck(ctx, worker, latency, err)
	if err != nil {
		result := map[string]any{"ok": false, "message": err.Error()}
		if status != 0 {
			result["status"] = status
		}
		writeJSON(w, 200, result)
		return
	}
	var manifest *workerManifest
	if value := payload.get("manifest"); value != nil {
		manifest = normalizeManifest(wireRecord(value))
	} else if _, ok := payload.get("commands").([]any); ok {
		manifest = normalizeManifest(payload)
	}
	note := "保留已有 "
	if manifest != nil {
		raw, _ := json.Marshal(manifest)
		updated, err := scanWorker(g.repo.db.QueryRowContext(ctx, `UPDATE workers SET manifest_json = ?,
			description = COALESCE(description, ?), updated_at = ? WHERE id = ? AND endpoint_url = ? AND signing_secret_enc = ? AND updated_at = ?
			RETURNING `+workerColumns, string(raw), nullString(jsTrim(payload.text("description"))), time.Now().UTC().Format(apiTimeLayout),
			worker.id, worker.endpoint, worker.signing, worker.updatedAt))
		if err == nil {
			worker, note = updated, "同步到 "
			g.adminChanged("workers")
		} else if errors.Is(err, sql.ErrNoRows) {
			if fresh, err := g.repo.workerByID(ctx, worker.id); err == nil {
				worker = fresh
			}
		} else {
			adminDBError(w, err, "")
			return
		}
	}
	count := 0
	if worker.manifest != nil {
		count = len(worker.manifest.Commands)
	}
	message := "连接成功（" + strconv.FormatInt(latency, 10) + "ms，" + note + strconv.Itoa(count) + " 条指令）"
	writeJSON(w, 200, map[string]any{"ok": true, "latencyMs": latency, "message": message, "worker": g.adminWorkerView(worker)})
}

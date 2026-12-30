package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func newAlertBindingTestGateway(t *testing.T, replies *[]string) *gateway {
	t.Helper()
	repo, err := openRepository(":memory:", "test-master-key-for-alert-binding")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = repo.db.Close() })
	g := newGatewayService(repo, nil, newQQClient())
	g.platforms["qq"] = platformAdapter{
		send: func(ctx context.Context, _ workerIdentity, _ botRecord, target deliveryTarget, msg wireObject, authorize func() apiResponse) apiResponse {
			if denied := authorize(); denied.status != 0 {
				return denied
			}
			if replies != nil {
				*replies = append(*replies, target.scene+":"+target.conversation+":"+msg.text("text"))
			}
			return apiResponse{status: 200, body: map[string]any{"ok": true, "scene": target.scene, "conversation": target.conversation, "text": msg.text("text")}}
		},
	}
	g.platforms["telegram"] = g.platforms["qq"]
	return g
}

func seedTestBot(t *testing.T, g *gateway, id, platform, creds string, enabled bool) botRecord {
	t.Helper()
	now := time.Now().UTC().Format(apiTimeLayout)
	enc := g.repo.encrypt([]byte(creds))
	en := 0
	if enabled {
		en = 1
	}
	if _, err := g.repo.db.Exec(`INSERT INTO bots(id, platform, label, credentials_enc, enabled, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`, id, platform, id, enc, en, now, now); err != nil {
		t.Fatal(err)
	}
	bot, err := g.repo.bot(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return bot
}

func callJSONHandler(t *testing.T, handler http.HandlerFunc, method, path string, pathVals map[string]string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range pathVals {
		req.SetPathValue(k, v)
	}
	rec := httptest.NewRecorder()
	handler(rec, req)
	return rec
}

func decodeResponseMap(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("invalid json response (%d): %s", rec.Code, rec.Body.String())
	}
	return out
}

func TestWorkerAlertBindingLifecycle(t *testing.T) {
	var replies []string
	g := newAlertBindingTestGateway(t, &replies)
	qqBot := seedTestBot(t, g, "qq-bot", "qq", `{"appId":"1","clientSecret":"s1","botSecret":"b1"}`, true)
	tgBot := seedTestBot(t, g, "tg-bot", "telegram", `{"botToken":"123:abc","webhookSecret":"wh"}`, true)
	disabledBot := seedTestBot(t, g, "off-bot", "qq", `{"appId":"2","clientSecret":"s2","botSecret":"b2"}`, false)

	// Invalid scene and disabled bot rejected
	if rec := callJSONHandler(t, g.adminIssueWorkerAlertCode, "POST", "/admin/bots/qq-bot/alert-bind-code",
		map[string]string{"id": "qq-bot"}, map[string]any{"scene": "channel"}); rec.Code != 400 {
		t.Fatalf("expected 400 for channel scene, got %d: %s", rec.Code, rec.Body.String())
	}
	if rec := callJSONHandler(t, g.adminIssueWorkerAlertCode, "POST", "/admin/bots/off-bot/alert-bind-code",
		map[string]string{"id": disabledBot.id}, map[string]any{"scene": "c2c"}); rec.Code != 409 {
		t.Fatalf("expected 409 for disabled bot, got %d: %s", rec.Code, rec.Body.String())
	}

	// Issue bind code for QQ group
	rec := callJSONHandler(t, g.adminIssueWorkerAlertCode, "POST", "/admin/bots/qq-bot/alert-bind-code",
		map[string]string{"id": qqBot.id}, map[string]any{"scene": "group"})
	if rec.Code != 201 {
		t.Fatalf("expected 201 issuing QQ bind code, got %d: %s", rec.Code, rec.Body.String())
	}
	qqCode := decodeResponseMap(t, rec)["code"].(string)
	if !workerAlertBindCode.MatchString(qqCode) {
		t.Fatalf("unexpected bind code format: %q", qqCode)
	}

	// Cannot redeem before chat confirmation
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": qqCode}); rec.Code != 409 {
		t.Fatalf("expected 409 before confirmation, got %d: %s", rec.Code, rec.Body.String())
	}

	// Reject mixing bindingCode and alertTarget
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": qqCode, "alertTarget": map[string]string{"scene": "group", "targetId": "G1"}}); rec.Code != 400 {
		t.Fatalf("expected 400 when both bindingCode and alertTarget provided, got %d", rec.Code)
	}

	// Wrong scene or extra args do not confirm the code
	g.confirmWorkerAlertCode(t.Context(), qqBot, inboundEvent{scene: "c2c", conversation: "USER_1", text: "/bind_alerts " + qqCode})
	g.confirmWorkerAlertCode(t.Context(), qqBot, inboundEvent{scene: "group", conversation: "GROUP_1", text: "/bind_alerts " + qqCode + " extra"})
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": qqCode}); rec.Code != 409 {
		t.Fatalf("expected 409 after invalid confirmations, got %d", rec.Code)
	}

	// Confirm in QQ group (uppercase input supported), then reject hijack from another group
	replies = nil
	g.confirmWorkerAlertCode(t.Context(), qqBot, inboundEvent{scene: "group", conversation: "GROUP_OK", text: "/bind_alerts " + strings.ToUpper(qqCode)})
	if len(replies) != 1 || !strings.Contains(replies[0], "已确认当前会话") {
		t.Fatalf("expected confirmation reply, got %v", replies)
	}
	g.confirmWorkerAlertCode(t.Context(), qqBot, inboundEvent{scene: "group", conversation: "GROUP_EVIL", text: "/bind_alerts " + qqCode})
	if len(replies) != 2 || !strings.Contains(replies[1], "已在其他会话使用") {
		t.Fatalf("expected hijack rejection reply, got %v", replies)
	}
	// Repeating in same conversation stays idempotent
	g.confirmWorkerAlertCode(t.Context(), qqBot, inboundEvent{scene: "group", conversation: "GROUP_OK", text: "/bind_alerts " + qqCode})
	if len(replies) != 3 || !strings.Contains(replies[2], "已确认当前会话") {
		t.Fatalf("expected idempotent confirmation reply, got %v", replies)
	}

	// Redeem atomically saves grant with GROUP_OK (not GROUP_EVIL)
	rec = callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": qqCode})
	if rec.Code != 200 {
		t.Fatalf("expected 200 redeeming QQ bind code, got %d: %s", rec.Code, rec.Body.String())
	}
	grant := decodeResponseMap(t, rec)["grant"].(map[string]any)
	target := grant["alertTarget"].(map[string]any)
	if target["scene"] != "group" || target["targetId"] != "GROUP_OK" {
		t.Fatalf("unexpected alertTarget: %#v", target)
	}

	// Code is consumed and cannot be reused
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": qqCode}); rec.Code != 409 {
		t.Fatalf("expected 409 reusing consumed code, got %d", rec.Code)
	}

	// Manual update (e.g. disabling proactive) continues to work
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": false, "alertTarget": map[string]string{"scene": "group", "targetId": "GROUP_OK"}}); rec.Code != 200 {
		t.Fatalf("expected 200 on manual alertTarget update, got %d: %s", rec.Code, rec.Body.String())
	}

	// Credential rotation invalidates confirmed code
	rec = callJSONHandler(t, g.adminIssueWorkerAlertCode, "POST", "/admin/bots/tg-bot/alert-bind-code",
		map[string]string{"id": tgBot.id}, map[string]any{"scene": "c2c"})
	tgCode := decodeResponseMap(t, rec)["code"].(string)
	g.confirmWorkerAlertCode(t.Context(), tgBot, inboundEvent{scene: "c2c", conversation: "42", text: "/bind_alerts " + tgCode})
	newEnc := g.repo.encrypt([]byte(`{"botToken":"123:rotated","webhookSecret":"wh2"}`))
	if _, err := g.repo.db.Exec(`UPDATE bots SET credentials_enc = ? WHERE id = ?`, newEnc, tgBot.id); err != nil {
		t.Fatal(err)
	}
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/tg-bot/"+workerAlertID,
		map[string]string{"botId": tgBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": tgCode}); rec.Code != 409 {
		t.Fatalf("expected 409 after credential rotation, got %d: %s", rec.Code, rec.Body.String())
	}

	// Expired code cannot be redeemed
	rec = callJSONHandler(t, g.adminIssueWorkerAlertCode, "POST", "/admin/bots/qq-bot/alert-bind-code",
		map[string]string{"id": qqBot.id}, map[string]any{"scene": "c2c"})
	expCode := decodeResponseMap(t, rec)["code"].(string)
	g.confirmWorkerAlertCode(t.Context(), qqBot, inboundEvent{scene: "c2c", conversation: "USER_EXP", text: "/bind_alerts " + expCode})
	if _, err := g.repo.db.Exec(`UPDATE worker_alert_bind_codes SET expires_at = ? WHERE bot_id = ?`, time.Now().Add(-time.Second).UnixMilli(), qqBot.id); err != nil {
		t.Fatal(err)
	}
	if rec := callJSONHandler(t, g.adminPutGrant, "PUT", "/admin/grants/qq-bot/"+workerAlertID,
		map[string]string{"botId": qqBot.id, "workerId": workerAlertID},
		map[string]any{"enabled": true, "allowProactive": true, "bindingCode": expCode}); rec.Code != 409 {
		t.Fatalf("expected 409 for expired code, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestWorkerAlertBindRouteBeatsExclusiveWorker(t *testing.T) {
	bot := botRecord{id: "tg-bot", platform: "telegram"}
	prefix := workerAlertBindCommand
	table := routeTable{
		grants: []workerGrant{{
			botID: bot.id, workerID: "w1", enabled: true, inboundMode: "exclusive",
			commandPrefix: &prefix, exposeAliases: false, allowedScenes: []string{"c2c", "group", "channel"}, priority: 10,
		}},
		workers: map[string]workerRecord{"w1": {id: "w1", name: "W1", enabled: true}},
	}
	for _, scene := range []string{"c2c", "group"} {
		decision := matchMessageRoute(table, bot, scene, "/bind_alerts 0123456789abcdef")
		if decision.code != "ROUTE_ALERT_BIND" {
			t.Fatalf("scene %s: expected ROUTE_ALERT_BIND, got %+v", scene, decision)
		}
		routes, _, _ := table.sceneRoutes(scene)
		if len(routes) != 0 {
			t.Fatalf("scene %s: expected reserved /bind_alerts not to be claimed, got %+v", scene, routes)
		}
	}
	if decision := matchMessageRoute(table, bot, "channel", "/bind_alerts 0123456789abcdef"); decision.code == "ROUTE_ALERT_BIND" {
		t.Fatalf("channel should not match ROUTE_ALERT_BIND: %+v", decision)
	}
}

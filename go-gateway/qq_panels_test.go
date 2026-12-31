package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

type qqPanelMockState struct {
	mu              sync.Mutex
	panels          map[string]qqPanelRecord
	created         []map[string]any
	updated         []string
	getCalls        int
	failScope       string
	failUpdateGroup bool
}

func newQQPanelMock(t *testing.T) (*httptest.Server, *qqPanelMockState) {
	t.Helper()
	st := &qqPanelMockState{panels: map[string]qqPanelRecord{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		st.mu.Lock()
		defer st.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")

		if r.Method == http.MethodPost && r.URL.Path == "/app/getAppAccessToken" {
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "tok-test", "expires_in": 7200})
			return
		}

		if r.Method == http.MethodGet && r.URL.Path == "/v2/panels" {
			st.getCalls++
			scope := r.URL.Query().Get("scope")
			var out []qqPanelRecord
			for _, rec := range st.panels {
				if rec.Scope == scope {
					out = append(out, rec)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"records": out, "next_cursor": "", "is_end": true})
			return
		}

		bodyBytes, _ := io.ReadAll(r.Body)
		if r.Method == http.MethodPost && r.URL.Path == "/v2/panels" {
			var req map[string]any
			_ = json.Unmarshal(bodyBytes, &req)
			if st.failScope != "" && req["scope"] == st.failScope {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 40030020, "message": "内容存在安全风险"})
				return
			}
			st.created = append(st.created, req)
			id := fmt.Sprintf("p_%d", len(st.panels)+1)
			panelRaw, _ := json.Marshal(req["panel"])
			var pb qqPanelBody
			_ = json.Unmarshal(panelRaw, &pb)
			st.panels[id] = qqPanelRecord{
				PanelID: id, Scope: req["scope"].(string), TargetType: req["target_type"].(string), Panel: pb,
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"panel_id": id})
			return
		}

		if r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/v2/panels/") {
			id := strings.TrimPrefix(r.URL.Path, "/v2/panels/")
			if st.failUpdateGroup && st.panels[id].Scope == "group" {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 40030020, "message": "内容存在安全风险"})
				return
			}
			var req struct {
				Panel qqPanelBody `json:"panel"`
			}
			_ = json.Unmarshal(bodyBytes, &req)
			st.updated = append(st.updated, id)
			rec := st.panels[id]
			rec.Panel = req.Panel
			st.panels[id] = rec
			_ = json.NewEncoder(w).Encode(map[string]any{"version": 2})
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv, st
}

func setupQQPanelGateway(t *testing.T, mockURL string) (*gateway, botRecord) {
	t.Helper()
	repo, err := openRepository(":memory:", "test-qq-panel-key")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = repo.db.Close() })
	g := newGatewayService(repo, nil, qqPanelMockClient(t, mockURL))
	bot := seedTestBot(t, g, "qq-bot", "qq", `{"appId":"123456","clientSecret":"secret"}`, true)

	now := bot.createdAt
	manifest := `{"commands":[{"name":"b50","usage":"/b50","description":"查询 B50 成绩"},{"name":"unbind","usage":"/unbind","description":"解除绑定"},{"name":"very_long_command_name","usage":"/very_long_command_name","description":"超长命令"}]}`
	if _, err := repo.db.Exec(`INSERT INTO workers(id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at)
		VALUES ('w_arc', 'Arc', 'Arc 服务', 'https://w.example.com', ?, 'hash_arc', ?, 1, ?, ?)`, repo.encrypt([]byte("sig")), manifest, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(`INSERT INTO grants(bot_id, worker_id, inbound_mode, command_prefix, enabled, expose_aliases, allow_proactive, allow_manage, allowed_scenes_json, priority, created_at, updated_at)
		VALUES (?, 'w_arc', 'routes', '/arc', 1, 1, 0, 0, '["c2c","group"]', 10, ?, ?)`, bot.id, now, now); err != nil {
		t.Fatal(err)
	}
	return g, bot
}

func qqPanelMockClient(t *testing.T, rawURL string) *qqClient {
	t.Helper()
	mock, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	q := newQQClient()
	base := http.DefaultTransport.(*http.Transport).Clone()
	t.Cleanup(base.CloseIdleConnections)
	q.api.Transport = roundTripperPanelFunc(func(r *http.Request) (*http.Response, error) {
		cloned := r.Clone(r.Context())
		cloned.URL.Scheme, cloned.URL.Host, cloned.Host = mock.Scheme, mock.Host, mock.Host
		return base.RoundTrip(cloned)
	})
	return q
}

type roundTripperPanelFunc func(*http.Request) (*http.Response, error)

func (f roundTripperPanelFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestQQPanelSyncCreatesAndIsIdempotentAndPreservesUserPanels(t *testing.T) {
	srv, st := newQQPanelMock(t)
	g, bot := setupQQPanelGateway(t, srv.URL)

	// Seed a user-created panel and a specific-scope gateway-named panel that must NOT be touched.
	st.panels["p_user"] = qqPanelRecord{PanelID: "p_user", Scope: "c2c", TargetType: "all", Panel: qqPanelBody{Remark: "用户自建", Items: []qqPanelItem{{Type: "command", Name: "签到"}}}}
	st.panels["p_spec"] = qqPanelRecord{PanelID: "p_spec", Scope: "group", TargetType: "specific", Panel: qqPanelBody{Remark: "bot-gateway 某个群专用"}}

	rec := callJSONHandler(t, g.adminSyncBot, "POST", "/admin/bots/"+bot.id+"/sync", map[string]string{"id": bot.id}, nil)
	if rec.Code != 200 {
		t.Fatalf("sync status=%d body=%s", rec.Code, rec.Body.String())
	}
	resp := decodeResponseMap(t, rec)
	if resp["ok"] != true {
		t.Fatalf("expected ok=true, got %v", resp["ok"])
	}
	if got := resp["detail"]; got != "QQ 面板已同步，跳过 2 项超长指令" {
		t.Errorf("unexpected sync detail: %q", got)
	}
	// Only group managed panel was pre-seeded as specific, so c2c creates 1 and group creates 1 -> 2 created.
	if len(st.created) != 2 {
		t.Fatalf("expected 2 created panels, got %d", len(st.created))
	}

	// Check created c2c panel contents.
	foundC2C := false
	for _, p := range st.panels {
		if p.TargetType == "all" && p.Panel.Remark == qqPanelManagedRemark && p.Scope == "c2c" {
			foundC2C = true
			names := map[string]bool{}
			for _, it := range p.Panel.Items {
				names[it.Name] = true
				if qqDisplayWidth(it.Name) > qqPanelMaxNameWidth || qqDisplayWidth(it.Desc) > qqPanelMaxDescWidth {
					t.Errorf("panel item exceeds width budget: %+v", it)
				}
			}
			for _, want := range []string{"/help", "/arc", "/b50", "/unbind"} {
				if !names[want] {
					t.Errorf("expected %q in panel items, got %v", want, names)
				}
			}
			if names["/very_long_command_name"] {
				t.Errorf("overlong command must not be included: %v", names)
			}
		}
	}
	if !foundC2C {
		t.Fatal("c2c managed panel not found")
	}
	// User-created and specific panels untouched.
	if st.panels["p_user"].Panel.Remark != "用户自建" || len(st.panels["p_user"].Panel.Items) != 1 {
		t.Fatal("user panel was modified")
	}
	if len(st.panels["p_spec"].Panel.Items) != 0 {
		t.Fatal("specific panel was modified")
	}

	// Second sync -> unchanged, no additional POST/PUT.
	rec2 := callJSONHandler(t, g.adminSyncBot, "POST", "/admin/bots/"+bot.id+"/sync", map[string]string{"id": bot.id}, nil)
	if rec2.Code != 200 {
		t.Fatalf("second sync failed: %s", rec2.Body.String())
	}
	if len(st.created) != 2 || len(st.updated) != 0 {
		t.Fatalf("expected unchanged second sync, created=%d updated=%d", len(st.created), len(st.updated))
	}
	resp2 := decodeResponseMap(t, rec2)
	for _, p := range resp2["panels"].([]any) {
		m := p.(map[string]any)
		if m["action"] != "unchanged" {
			t.Errorf("expected unchanged action, got %v", m)
		}
	}
}

func TestQQPanelSyncUpdatesManagedPanelAndReportsErrors(t *testing.T) {
	srv, st := newQQPanelMock(t)
	g, bot := setupQQPanelGateway(t, srv.URL)

	// Pre-seed an existing managed panel with outdated items in c2c, and a specific panel in group.
	st.panels["p_old"] = qqPanelRecord{
		PanelID: "p_old", Scope: "c2c", TargetType: "all",
		Panel: qqPanelBody{Remark: qqPanelManagedRemark, Items: []qqPanelItem{{Type: "command", Name: "/old"}}},
	}
	st.panels["p_group_spec"] = qqPanelRecord{
		PanelID: "p_group_spec", Scope: "group", TargetType: "specific",
		Panel: qqPanelBody{Remark: qqPanelManagedRemark},
	}

	rec := callJSONHandler(t, g.adminSyncBot, "POST", "/admin/bots/"+bot.id+"/sync", map[string]string{"id": bot.id}, nil)
	if rec.Code != 200 {
		t.Fatalf("sync status=%d body=%s", rec.Code, rec.Body.String())
	}
	if len(st.updated) != 1 || st.updated[0] != "p_old" {
		t.Fatalf("expected PUT to p_old only, got %v", st.updated)
	}
	if len(st.created) != 1 || st.created[0]["scope"] != "group" || st.created[0]["target_type"] != "all" {
		t.Fatalf("expected 1 POST for group all, got %+v", st.created)
	}

	// Failure on group scope should return 502 and preserve error message.
	// Force group managed panel to differ so sync issues a PUT (or test POST on a fresh scope mismatch).
	st.panels["p_3"] = qqPanelRecord{
		PanelID: "p_3", Scope: "group", TargetType: "all",
		Panel: qqPanelBody{Remark: "bot-gateway old", Items: []qqPanelItem{{Type: "command", Name: "/stale"}}},
	}
	// Mock PUT failure when group items are requested:
	st.failUpdateGroup = true
	recFail := callJSONHandler(t, g.adminSyncBot, "POST", "/admin/bots/"+bot.id+"/sync", map[string]string{"id": bot.id}, nil)
	if recFail.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on QQ failure, got %d body=%s", recFail.Code, recFail.Body.String())
	}
	respFail := decodeResponseMap(t, recFail)
	if msg, _ := respFail["error"].(string); !strings.Contains(msg, "group") {
		t.Fatalf("expected group in error message, got %v", respFail["error"])
	}
}

func TestQQPanelWidthHelpers(t *testing.T) {
	if qqDisplayWidth("12345678901234") != 14 || qqDisplayWidth(strings.Repeat("汉", 8)) != 16 {
		t.Fatalf("unexpected width calc: %d %d", qqDisplayWidth("12345678901234"), qqDisplayWidth(strings.Repeat("汉", 8)))
	}
	got := qqTruncateWidth("这是一条非常非常非常非常长的中文描述文字", qqPanelMaxDescWidth)
	if qqDisplayWidth(got) > qqPanelMaxDescWidth {
		t.Fatalf("truncated desc too wide: %d (%q)", qqDisplayWidth(got), got)
	}
}

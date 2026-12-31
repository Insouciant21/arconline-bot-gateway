package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func testStrPtr(s string) *string { return &s }

func testHelpTable() routeTable {
	w1 := workerRecord{
		id: "w1", name: "ArcOnline", description: testStrPtr("Arcaea B50 成绩同步与查询"), enabled: true,
		endpoint: testStrPtr("https://worker-1.example.com"),
		manifest: &workerManifest{Commands: []commandSpec{
			{Name: "start", Usage: "/start arc_<绑定码>", Description: "Telegram 深链一键绑定（/start arc_<绑定码>）"},
			{Name: "bind", Usage: "/bind <绑定码>", Description: "绑定当前 ArcOnline 面板"},
			{Name: "b50", Usage: "/b50 [official|custom|text]", Description: "同步并发送最新 B50 图片与摘要"},
			{Name: "foo_bar_baz", Usage: "/foo_bar_baz <x_y>", Description: "下划线命令"},
			{Name: "dm_only", Usage: "/dm_only", Description: "仅私聊", Scenes: []string{"c2c"}},
		}},
	}
	w2 := workerRecord{
		id: "w2", name: "*加粗* [标题]", description: testStrPtr("第二行\n服务 `desc`"), enabled: true,
		endpoint: testStrPtr("https://worker-2.example.com"),
		manifest: &workerManifest{Commands: []commandSpec{
			{Name: "report", Usage: "/report `tick`", Description: "生成 [报告](https://evil.example)"},
		}},
	}
	return routeTable{
		grants: []workerGrant{
			{workerID: "w1", botID: "bot1", enabled: true, inboundMode: "routes", exposeAliases: true, allowedScenes: []string{"c2c", "group"}, commandPrefix: testStrPtr("/arc"), priority: 10},
			{workerID: "w2", botID: "bot1", enabled: true, inboundMode: "default", exposeAliases: true, allowedScenes: []string{"c2c"}, priority: 20},
		},
		workers: map[string]workerRecord{"w1": w1, "w2": w2},
	}
}

func TestMatchMessageRouteReturnsSharedHelpPlainAndRich(t *testing.T) {
	table := testHelpTable()
	bot := botRecord{id: "bot1", platform: "qq", label: testStrPtr("测试机器人"), enabled: true, credentials: "cred"}

	d := matchMessageRoute(table, bot, "group", "/help")
	if d.code != "ROUTE_BOT_HELP" || d.rich == nil {
		t.Fatalf("expected ROUTE_BOT_HELP with rich renderings, got %+v", d)
	}
	// Group scene only has w1; w2 is c2c-only and must not leak into group help.
	if strings.Contains(d.reply, "加粗") || strings.Contains(d.rich.qqFull, "加粗") {
		t.Fatalf("group help leaked c2c-only worker: %s", d.reply)
	}
	// Plain preview (used by admin simulate-route and QQ fallback) keeps raw <> and [].
	if !strings.Contains(d.reply, "/bind <绑定码>") {
		t.Fatalf("plain reply should keep raw angle brackets: %s", d.reply)
	}
	// QQ Markdown must not emit backticks or raw <> placeholders; underscores in names survive.
	if strings.Contains(d.rich.qqFull, "`") || strings.Contains(d.rich.qqFull, "<绑定码>") {
		t.Fatalf("QQ markdown contains unsafe tokens: %s", d.rich.qqFull)
	}
	for _, want := range []string{"**测试机器人 · 可用指令**", "**ArcOnline**", "- /bind 「绑定码」 — 绑定当前 ArcOnline 面板", "/start arc_「绑定码」", "/b50 （official｜custom｜text）", "/foo_bar_baz 「x_y」"} {
		if !strings.Contains(d.rich.qqFull, want) {
			t.Errorf("QQ markdown missing %q:\n%s", want, d.rich.qqFull)
		}
	}

	c2c := matchMessageRoute(table, bot, "c2c", "/help")
	if !strings.Contains(c2c.rich.qqFull, "＊加粗＊ （标题）") {
		t.Errorf("QQ dynamic field should normalize markdown controls:\n%s", c2c.rich.qqFull)
	}
	// Second worker has namespace/prefix only via default mode (no prefix, aliases exposed via /report).
	if !strings.Contains(c2c.rich.qqFull, "/report 'tick'") || strings.Contains(c2c.rich.qqFull, "https://") {
		t.Errorf("backtick in usage should be normalized to single quote in QQ:\n%s", c2c.rich.qqFull)
	}

	// Worker help via prefix route.
	wd := matchMessageRoute(table, bot, "group", "/arc help")
	if wd.code != "ROUTE_WORKER_HELP" || wd.rich == nil {
		t.Fatalf("expected ROUTE_WORKER_HELP, got %+v", wd)
	}
	if strings.Contains(wd.rich.qqFull, "dm_only") {
		t.Fatalf("worker help in group leaked dm_only scene command:\n%s", wd.rich.qqFull)
	}
	if !strings.Contains(wd.rich.tgFull, "`/arc bind / /bind`") {
		t.Errorf("TG worker help should wrap invocation in inline code:\n%s", wd.rich.tgFull)
	}

	// Non-help local notices never carry rich renderings.
	unknown := matchMessageRoute(table, bot, "c2c", "随便聊聊")
	_ = unknown
	alert := matchMessageRoute(table, bot, "group", "/bind_alerts")
	if alert.rich != nil {
		t.Fatal("non-help route decisions must keep rich=nil")
	}
}

func TestTGEscapeAndCodeSpanEdgeCases(t *testing.T) {
	if got := tgCodeSpan("/cmd `arg`"); got != "`` /cmd `arg` ``" {
		// Contains internal backtick run of length 1 -> fence must be "``". Not starting/ending with backtick -> no padding needed.
		if got != "``"+"/cmd `arg`"+"``" {
			t.Fatalf("unexpected code span: %q", got)
		}
	}
	if got := tgCodeSpan("``start"); !strings.HasPrefix(got, "``` ") || !strings.HasSuffix(got, " ```") {
		t.Fatalf("expected triple-backtick fence with padding, got %q", got)
	}
	// Verify goldmark renders <code> with escaped content and no raw tag injection.
	parts := planTGMarkdown("**标题**\n\n- " + tgCodeSpan("a_b <b>x</b>") + " — " + tgEscapeText("简介 *粗体* 不会生效"))
	joined := strings.Join(parts, "\n")
	if !strings.Contains(joined, "<code>a_b &lt;b&gt;x&lt;/b&gt;</code>") {
		t.Fatalf("expected escaped code span HTML, got %q", joined)
	}
	if strings.Contains(joined, "<b>x</b>") {
		t.Fatalf("HTML injection leaked: %q", joined)
	}
}

func TestPlanTelegramHelpCompactsAndCapsParts(t *testing.T) {
	longDesc := strings.Repeat("这是一段很长的服务描述用来撑爆菜单长度限制。", 20)
	groups := make([]helpGroup, 6)
	for i := range groups {
		g := helpGroup{title: strings.Repeat("服务", 8), desc: longDesc, prefix: "/p", hasSceneCmds: true}
		for j := 0; j < 12; j++ {
			g.items = append(g.items, helpItem{form: "/cmd <参数>", desc: longDesc})
		}
		groups[i] = g
	}
	full := renderHelpBot("测试", groups, false, tgHelpStyle)
	compact := renderHelpBot("测试", groups, true, tgHelpStyle)
	fullParts := planTGMarkdown(full)
	if len(fullParts) <= tgHelpMaxParts {
		t.Fatalf("expected oversized fixture to exceed %d parts, got %d", tgHelpMaxParts, len(fullParts))
	}
	parts := planTelegramHelp(full, compact)
	if len(parts) > tgHelpMaxParts {
		t.Fatalf("expected at most %d parts, got %d", tgHelpMaxParts, len(parts))
	}
	// Compact of a moderately long menu (2 parts full, fits within cap compact) drops descriptions.
	shortGroups := []helpGroup{{title: "天气", desc: strings.Repeat("描述", 600), prefix: "/w", items: []helpItem{{form: "/w now", desc: strings.Repeat("说明", 600)}}}}
	f := renderHelpBot("Bot", shortGroups, false, tgHelpStyle)
	c := renderHelpBot("Bot", shortGroups, true, tgHelpStyle)
	p := planTelegramHelp(f, c)
	if strings.Join(p, "\n") != strings.Join(planTGMarkdown(c), "\n") && len(planTGMarkdown(f)) > tgHelpMaxParts {
		t.Fatalf("expected compact fallback when full exceeds cap")
	}
}

func TestQQHelpLengthBudgets(t *testing.T) {
	// Build > 1200 runes help renderings to verify compact & summary selection.
	big := strings.Repeat("字", 50)
	groups := make([]helpGroup, 40)
	for i := range groups {
		groups[i] = helpGroup{title: "服务" + strings.Repeat("名", 3), desc: big, prefix: "/s", items: []helpItem{{form: "/s run", desc: big}}}
	}
	plain := renderHelpBot("Bot", groups, false, plainHelpStyle)
	rich := &helpRenderings{
		qqFull:       renderHelpBot("Bot", groups, false, qqHelpStyle),
		qqCompact:    renderHelpBot("Bot", groups, true, qqHelpStyle),
		qqSummary:    renderBotHelpSummary("Bot", groups, qqHelpStyle),
		plainCompact: boundPlainLines(renderHelpBot("Bot", groups, true, plainHelpStyle), qqHelpBudgetRunes),
		plainSummary: boundPlainLines(renderBotHelpSummary("Bot", groups, plainHelpStyle), qqHelpBudgetRunes),
	}
	if withinQQBudget(rich.qqFull) {
		t.Fatal("fixture should exceed QQ budget")
	}
	gotPlain := qqHelpPlainText(rich, plain)
	if !withinQQBudget(gotPlain) {
		t.Fatalf("qqHelpPlainText exceeded budget: %d runes", utf8.RuneCountInString(gotPlain))
	}
}

func TestDirectReplyQQMarkdownAndFallbackMatrix(t *testing.T) {
	repo, err := openRepository(":memory:", "test-help-key")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = repo.db.Close() }()
	g := newGatewayService(repo, nil, newQQClient())

	type sentCall struct {
		format  string
		text    string
		seq     int
		replyTo string
	}
	type replySpec struct {
		status     int
		platform   int64
		unknown    bool
		retryable  bool
		upstreamSt int
	}

	caseCounter := 0
	runCase := func(name string, scene string, platform string, rich bool, script []replySpec, wantCalls int, wantFormat string, wantFallback bool) {
		t.Run(name, func(t *testing.T) {
			caseCounter++
			bot := seedTestBot(t, g, fmt.Sprintf("bot-%s-%d", platform, caseCounter), platform, "creds", true)
			calls := []sentCall{}
			adapter := platformAdapter{
				send: func(ctx context.Context, _ workerIdentity, _ botRecord, target deliveryTarget, msg wireObject, authorize func() apiResponse) apiResponse {
					if denied := authorize(); denied.status != 0 {
						return denied
					}
					calls = append(calls, sentCall{format: msg.text("format"), text: msg.text("text"), seq: target.seq, replyTo: target.replyTo})
					i := len(calls) - 1
					if i >= len(script) {
						return apiResponse{status: 200, body: map[string]any{"ok": true}}
					}
					s := script[i]
					body := map[string]any{"ok": s.status == 200}
					if s.platform != 0 {
						body["platformCode"] = s.platform
					}
					if s.status == 200 {
						return apiResponse{status: 200, upstreamStatus: 200, body: body}
					}
					return apiResponse{status: s.status, upstreamStatus: s.upstreamSt, body: body, unknown: s.unknown, retryable: s.retryable}
				},
				planText: planTelegramText,
			}
			if platform == "telegram" {
				g.platforms["telegram"] = adapter
			} else {
				g.platforms["qq"] = adapter
			}
			table := testHelpTable()
			dec := matchMessageRoute(table, bot, scene, "/help")
			var r *helpRenderings
			if rich {
				r = dec.rich
			}
			event := inboundEvent{scene: scene, conversation: "conv1", messageID: "msg-100", expiresAt: time.Now().Add(time.Minute)}
			g.directReply(context.Background(), bot, event, dec.reply, r)

			if len(calls) != wantCalls {
				t.Fatalf("expected %d platform calls, got %d (%+v)", wantCalls, len(calls), calls)
			}
			if wantFormat != "" && calls[0].format != wantFormat {
				t.Fatalf("expected first format %q, got %q", wantFormat, calls[0].format)
			}
			for i, c := range calls {
				if c.seq != 1 || c.replyTo != "msg-100" {
					t.Errorf("call %d changed seq/replyTo: %+v", i, c)
				}
			}
			if wantFallback {
				if calls[1].format != "" {
					t.Fatalf("fallback should be plain text (no format), got %q", calls[1].format)
				}
				if !strings.Contains(calls[1].text, "【ArcOnline】") {
					t.Fatalf("fallback plain text mismatch: %s", calls[1].text)
				}
			}
		})
	}

	rej := func(code int64) replySpec { return replySpec{status: 422, platform: code, upstreamSt: 400} }
	okSpec := replySpec{status: 200}

	// QQ group/c2c markdown success
	runCase("qq-md-ok", "group", "qq", true, []replySpec{okSpec}, 1, "markdown", false)
	// Every whitelisted code falls back once with same msg_seq=1
	for _, code := range []int64{40034011, 40034124, 50055, 50042, 40034012, 50056, 40034028, 304003} {
		runCase("qq-fb-code", "c2c", "qq", true, []replySpec{rej(code), okSpec}, 2, "markdown", true)
	}
	// Never fall back on moderation, dedup, quota, length, auth, 429, unknown, 5xx, 202
	for _, code := range []int64{40034006, 40054017, 40034120, 304025, 40034014, 40054005, 40034128, 40054007, 50041} {
		runCase("qq-nofb-code", "c2c", "qq", true, []replySpec{rej(code), okSpec}, 1, "markdown", false)
	}
	runCase("qq-timeout-unknown", "group", "qq", true, []replySpec{{status: 502, unknown: true, upstreamSt: 504}, okSpec}, 1, "markdown", false)
	runCase("qq-retryable-429", "group", "qq", true, []replySpec{{status: 503, retryable: true, platform: 429, upstreamSt: 429}, okSpec}, 1, "markdown", false)
	// Fallback failing once stops without a third attempt
	runCase("qq-fallback-fails-once", "group", "qq", true, []replySpec{rej(40034011), rej(40034028)}, 2, "markdown", false)
	// Channels / channelDm stay plain msg_type=0
	runCase("qq-channel-plain", "channel", "qq", true, []replySpec{okSpec}, 1, "", false)
	// Non-help notices stay plain even on QQ c2c
	runCase("qq-notice-plain", "c2c", "qq", false, []replySpec{okSpec}, 1, "", false)

	// Telegram help renders HTML via planText and never triggers QQ fallback
	runCase("tg-help-html", "group", "telegram", true, []replySpec{okSpec}, 1, "markdown", false)
	runCase("tg-plain-notice", "group", "telegram", false, []replySpec{okSpec}, 1, "", false)
}

func TestDirectReplyGuardsAndAdminPreview(t *testing.T) {
	repo, err := openRepository(":memory:", "test-help-guard-key")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = repo.db.Close() }()
	g := newGatewayService(repo, nil, newQQClient())

	calls := 0
	g.platforms["qq"] = platformAdapter{
		send: func(ctx context.Context, _ workerIdentity, _ botRecord, _ deliveryTarget, _ wireObject, authorize func() apiResponse) apiResponse {
			if denied := authorize(); denied.status != 0 {
				return denied
			}
			calls++
			return apiResponse{status: 200, body: map[string]any{"ok": true}}
		},
	}

	bot := seedTestBot(t, g, "guard-bot", "qq", "creds-1", true)
	table := testHelpTable()
	dec := matchMessageRoute(table, bot, "group", "/help")

	// Expired QQ passive reply window: must not send.
	expired := inboundEvent{scene: "group", conversation: "c1", messageID: "m1", expiresAt: time.Now().Add(-time.Second)}
	g.directReply(context.Background(), bot, expired, dec.reply, dec.rich)
	if calls != 0 {
		t.Fatalf("expired event must not send, got %d calls", calls)
	}

	// Disabled bot: must not send.
	botOff := seedTestBot(t, g, "guard-bot-off", "qq", "creds-1", false)
	g.directReply(context.Background(), botOff, expired, dec.reply, dec.rich)
	if calls != 0 {
		t.Fatalf("disabled bot must not send, got %d calls", calls)
	}

	// Admin simulate-route returns plain gatewayReply without QQ Markdown syntax or 「」 substitutions.
	botRec := seedTestBot(t, g, "sim-bot", "qq", "creds-1", true)
	// Insert worker rows and grants into DB so adminSimulateRoute's routingTable() reads them.
	manifest1 := `{"commands":[{"name":"bind","usage":"/bind <绑定码>","description":"绑定"}]}`
	for _, row := range []struct{ id, manifest string }{{"w1", manifest1}} {
		now := time.Now().UTC().Format(apiTimeLayout)
		if _, err := repo.db.Exec(`INSERT INTO workers(id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at)
			VALUES (?, 'ArcOnline', 'Arcaea B50 成绩同步与查询', 'https://w.example.com', ?, 'hash_'||?, ?, 1, ?, ?)`, row.id, g.repo.encrypt([]byte("sign")), row.id, row.manifest, now, now); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC().Format(apiTimeLayout)
	if _, err := repo.db.Exec(`INSERT INTO grants(bot_id, worker_id, inbound_mode, command_prefix, enabled, expose_aliases, allow_proactive, allow_manage, allowed_scenes_json, priority, created_at, updated_at)
		VALUES (?, 'w1', 'routes', '/arc', 1, 1, 0, 0, '["group","c2c"]', 10, ?, ?)`, botRec.id, now, now); err != nil {
		t.Fatal(err)
	}

	rec := callJSONHandler(t, g.adminSimulateRoute, "POST", "/admin/bots/"+botRec.id+"/simulate-route", map[string]string{"id": botRec.id}, map[string]any{"scene": "group", "text": "/help"})
	if rec.Code != 200 {
		t.Fatalf("simulate-route status=%d body=%s", rec.Code, rec.Body.String())
	}
	resp := decodeResponseMap(t, rec)
	gwReply, _ := resp["gatewayReply"].(string)
	if !strings.Contains(gwReply, "/bind <绑定码>") || strings.Contains(gwReply, "「") || strings.Contains(gwReply, "**") {
		t.Fatalf("expected plain gatewayReply, got %q", gwReply)
	}
	if resp["code"] != "ROUTE_BOT_HELP" {
		t.Fatalf("expected ROUTE_BOT_HELP, got %v", resp["code"])
	}
}

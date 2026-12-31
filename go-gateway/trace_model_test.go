package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func traceTestServer(t *testing.T, handler http.Handler) string {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return srv.URL
}

func traceTestQQClient(t *testing.T, rawURL string) *qqClient {
	t.Helper()
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	q := newQQClient()
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	t.Cleanup(tr.CloseIdleConnections)
	rt := func(r *http.Request) (*http.Response, error) {
		switch r.URL.Hostname() {
		case "api.bot.qq.com", "bots.qq.com":
			c := r.Clone(r.Context())
			c.URL.Scheme, c.URL.Host, c.Host = parsed.Scheme, parsed.Host, parsed.Host
			return tr.RoundTrip(c)
		}
		return nil, &url.Error{Op: r.Method, URL: r.URL.String(), Err: errors.New("unexpected host")}
	}
	q.api.Transport = roundTripFuncTrace(rt)
	q.public.Transport = roundTripFuncTrace(rt)
	return q
}

type roundTripFuncTrace func(*http.Request) (*http.Response, error)

func (f roundTripFuncTrace) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func seedTraceBotAndWorker(t *testing.T, g *gateway) botRecord {
	t.Helper()
	now := time.Now().UTC().Format(apiTimeLayout)
	enc := g.repo.encrypt([]byte(`{"appId":"app-trace-1","clientSecret":"secret-1"}`))
	tokenSum := sha256.Sum256([]byte("tok-trace"))
	if _, err := g.repo.db.Exec(`INSERT INTO bots(id, platform, label, credentials_enc, enabled, created_at, updated_at)
		VALUES ('b-trace', 'qq', 'trace bot', ?, 1, ?, ?)`, enc, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := g.repo.db.Exec(`INSERT INTO workers (id, name, signing_secret_enc, api_token_hash, enabled, created_at, updated_at)
		VALUES ('w-trace', 'worker', '', ?, 1, ?, ?)`, hex.EncodeToString(tokenSum[:]), now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := g.repo.db.Exec(`INSERT INTO grants (bot_id, worker_id, enabled, inbound_mode, allowed_scenes_json, allow_proactive, proactive_scenes_json, priority, created_at, updated_at)
		VALUES ('b-trace', 'w-trace', 1, 'default', '["c2c"]', 1, '["c2c"]', 100, ?, ?)`, now, now); err != nil {
		t.Fatal(err)
	}
	bot, err := g.repo.bot(t.Context(), "b-trace")
	if err != nil {
		t.Fatal(err)
	}
	return bot
}

func callReplies(t *testing.T, g *gateway, token, traceParentHdr string) string {
	t.Helper()
	raw := mustJSON(map[string]any{
		"replyToken": token,
		"message":    map[string]any{"type": "text", "text": "hello"},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/replies", bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer tok-trace")
	req.Header.Set("Content-Type", "application/json")
	if traceParentHdr != "" {
		req.Header.Set("traceparent", traceParentHdr)
	}
	rec := httptest.NewRecorder()
	g.routes().ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("POST /v1/replies status=%d body=%s", rec.Code, rec.Body.String())
	}
	return rec.Header().Get("X-Request-Id")
}

func TestTraceModelJoinsWorkerReplyIntoOriginalTraceTree(t *testing.T) {
	qqSrv := traceTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getAppAccessToken"):
			writeJSON(w, 200, map[string]any{"access_token": "tok", "expires_in": "7200"})
		case strings.HasSuffix(r.URL.Path, "/messages"):
			writeJSON(w, 200, map[string]any{"id": "m-1", "trace_id": "qq-upstream-trace-xyz"})
		default:
			t.Errorf("unexpected QQ request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	repo, err := openRepository(":memory:", "test-master-key-trace-join")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	g := newGatewayService(repo, nil, traceTestQQClient(t, qqSrv))
	bot := seedTraceBotAndWorker(t, g)

	// Simulate inbound webhook -> routing -> worker spans in trace T.
	ctx, incoming := g.beginSpan(t.Context(), requestRecord{Kind: "incoming", Operation: "POST /webhooks/qq/indev"})
	rctx, routing := g.beginSpan(ctx, requestRecord{Kind: "routing", Operation: "message.created"})
	_, wspan := g.beginSpan(rctx, requestRecord{Kind: "worker", Operation: "POST event"})
	routing.finish(200)
	wspan.finish(200)

	// Issue a replyToken that carries ParentSpanID pointing at the worker span.
	tok := replyToken{
		Version: 1, SessionID: "b-trace:c2c:u1:m1", BotID: bot.id, Platform: "qq", WorkerID: "w-trace",
		Scene: "c2c", ConversationID: "u1", SenderID: "u1", ReplyTo: "m1", EventID: "evt-1",
		ExpiresAt: time.Now().Add(5 * time.Minute).UnixMilli(), MaxMessages: 5,
		TraceID: incoming.record.TraceID, ParentSpanID: wspan.record.ID,
	}
	token := "rpl_" + signToken(g.signingKey, "reply", tok)

	g.monitor.flush(ctx)

	// 1) Reply without explicit traceparent header joins via replyToken.
	replyReqID := callReplies(t, g, token, "")

	// 2) Reply with traceparent header pointing to another parent span still joins cleanly via traceparent.
	externalTrace := strings.ReplaceAll(fmt.Sprintf("%032x", 123456789), " ", "")
	tpHeader := "00-" + externalTrace + "-0123456789abcdef-01"
	tpReplyReqID := callReplies(t, g, token, tpHeader)
	g.monitor.flush(ctx)

	page, err := readRequestHistory(ctx, repo.db, url.Values{"requestId": {replyReqID}})
	if err != nil {
		t.Fatal(err)
	}
	if page.TraceID == nil || *page.TraceID != incoming.record.TraceID {
		t.Fatalf("expected joined TraceID %s, got %v", incoming.record.TraceID, page.TraceID)
	}
	byID := map[string]requestRecord{}
	traceSet := map[string]bool{}
	for _, raw := range page.Records {
		var r requestRecord
		if err := json.Unmarshal(raw, &r); err != nil {
			t.Fatal(err)
		}
		byID[r.ID] = r
		traceSet[r.TraceID] = true
	}
	// Original webhook chain and reply subtree all share one TraceID.
	if len(traceSet) != 1 {
		t.Fatalf("expected single TraceID across full trace, got %v", traceSet)
	}
	if _, ok := byID[incoming.record.ID]; !ok {
		t.Fatal("trace query missing root incoming span")
	}
	if _, ok := byID[wspan.record.ID]; !ok {
		t.Fatal("trace query missing upstream worker span")
	}
	// Find reply's incoming POST /v1/replies span and verify ParentID chain -> sendMessage -> send_message stage.
	var replyRoot *requestRecord
	for i := range page.Records {
		var r requestRecord
		_ = json.Unmarshal(page.Records[i], &r)
		if r.Kind == "incoming" && r.Operation == "POST /v1/replies" && r.ID == replyReqID {
			replyRoot = &r
		}
	}
	if replyRoot == nil || replyRoot.ParentID != wspan.record.ID {
		t.Fatalf("reply span ParentID not linked to worker span: %+v", replyRoot)
	}
	childrenOf := func(parent string) []requestRecord {
		out := []requestRecord{}
		for _, raw := range page.Records {
			var r requestRecord
			_ = json.Unmarshal(raw, &r)
			if r.ParentID == parent {
				out = append(out, r)
			}
		}
		return out
	}
	msgChildren := []requestRecord{}
	for _, c := range childrenOf(replyRoot.ID) {
		if c.Kind == "platform" && strings.HasPrefix(c.Operation, "sendMessage") {
			msgChildren = append(msgChildren, c)
		}
	}
	if len(msgChildren) != 1 {
		t.Fatalf("expected 1 sendMessage under reply root, got %d", len(msgChildren))
	}
	sendMsg := &msgChildren[0]
	var stageKids []requestRecord
	for _, c := range childrenOf(sendMsg.ID) {
		if c.Kind == "stage" && c.Operation == "send_message" {
			stageKids = append(stageKids, c)
		}
	}
	if len(stageKids) != 1 {
		t.Fatalf("expected 1 send_message stage child under sendMessage, got %d", len(stageKids))
	}
	sendStage := &stageKids[0]
	if sendStage.DurationMS == nil || sendStage.Outcome == "running" {
		t.Fatalf("send_message stage span not finished: %+v", sendStage)
	}
	if sendStage.PlatformTraceID != "qq-upstream-trace-xyz" || sendStage.Attributes["http.response.status_code"] != float64(200) {
		t.Fatalf("stage span missing platform trace or http status: %+v", sendStage)
	}
	// Verify stage child spans are excluded from top-level spans list by default but included with kind=stage.
	stageOnly, err := readRequestHistory(ctx, repo.db, url.Values{"hours": {"1"}, "kind": {"stage"}})
	if err != nil || len(stageOnly.Records) == 0 {
		t.Fatalf("kind=stage filter returned %d records (err=%v)", len(stageOnly.Records), err)
	}

	// External traceparent with a different trace is preserved as a Link while keeping the reply token's trace tree intact.
	tpPage, err := readRequestHistory(ctx, repo.db, url.Values{"requestId": {tpReplyReqID}})
	if err != nil {
		t.Fatal(err)
	}
	foundTP := false
	for _, raw := range tpPage.Records {
		var r requestRecord
		_ = json.Unmarshal(raw, &r)
		if r.ID == tpReplyReqID {
			foundTP = r.TraceID == incoming.record.TraceID && len(r.Links) > 0
			hasExternal := false
			for _, l := range r.Links {
				if l.TraceID == externalTrace {
					hasExternal = true
				}
			}
			foundTP = foundTP && hasExternal
		}
	}
	if !foundTP {
		t.Fatal("expected token trace kept on reply and external traceparent stored in Links")
	}

	// Original routing/worker spans must keep their original TraceID (no retroactive mutation bug).
	origPage, err := readRequestHistory(ctx, repo.db, url.Values{"requestId": {incoming.record.ID}})
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range origPage.Records {
		var r requestRecord
		_ = json.Unmarshal(raw, &r)
		if r.TraceID != incoming.record.TraceID {
			t.Fatalf("original span %s TraceID changed to %s", r.ID, r.TraceID)
		}
	}
}

func TestPostWorkerSendsW3CTraceParentHeader(t *testing.T) {
	var gotTP string
	workerSrv := traceTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTP = r.Header.Get("traceparent")
		writeJSON(w, 200, map[string]any{"action": "ignore"})
	}))
	repo, err := openRepository(":memory:", "test-master-key-trace-tp")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	qClient := newQQClient()
	qClient.api = &http.Client{}
	g := newGatewayService(repo, nil, qClient)
	g.workerAPI = &http.Client{Timeout: 5 * time.Second}
	g.privateWorkers = true
	g.workerTimeout = 5 * time.Second
	enc := g.repo.encrypt([]byte("signing-secret"))
	wFull := workerRecord{id: "w-tp", name: "w", endpoint: &workerSrv, signing: enc}
	ctx, root := g.beginSpan(t.Context(), requestRecord{Kind: "routing", Operation: "message.created"})
	_, _, _, err = g.postWorker(ctx, wFull, "event", "d1", map[string]any{"a": 1}, func(wireObject) bool { return true })
	if err != nil {
		t.Fatalf("postWorker err: %v", err)
	}
	root.finish(200)
	wantPrefix := "00-" + strings.ReplaceAll(root.record.TraceID, "-", "") + "-"
	if !strings.HasPrefix(gotTP, wantPrefix) {
		t.Fatalf("traceparent=%q want prefix %q", gotTP, wantPrefix)
	}
}

func TestTracesViewSamplingAndAttributeLimits(t *testing.T) {
	repo, err := openRepository(":memory:", "test-master-key-trace-view")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	g := newGatewayService(repo, nil, newQQClient())

	// Build two traces: one webhook + child span, and one worker ping.
	ctx, root := g.beginSpan(t.Context(), requestRecord{Kind: "incoming", Operation: "POST /webhooks/qq/{botId}", BotID: "b1", Platform: "qq"})
	_, child := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "sendMessage (text)"})
	child.finish(200)
	root.finish(200)

	_, ping := g.beginSpan(t.Context(), requestRecord{Kind: "worker", Operation: "POST ping", WorkerID: "w1"})
	ping.finish(200)

	// Oversized attribute map must be trimmed with warning attribute, never breaking span marshaling.
	bigAttrs := map[string]any{}
	for i := range 40 {
		bigAttrs[fmt.Sprintf("attr_%02d", i)] = strings.Repeat("x", 1000)
	}
	root.setAttributes(bigAttrs)
	root.addEvent("user.custom", map[string]any{"k": "v", "bad": []int{1, 2}})
	g.monitor.flush(t.Context())

	view, err := readRequestHistory(t.Context(), repo.db, url.Values{"view": {"traces"}, "hours": {"1"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Traces) != 1 || view.Traces[0].TraceID != root.record.TraceID {
		t.Fatalf("traces view should exclude POST ping by default: %+v", view.Traces)
	}
	item := view.Traces[0]
	if item.SpanCount != 2 || item.RootOp != "POST /webhooks/qq/{botId}" {
		t.Fatalf("unexpected trace summary: %+v", item)
	}

	viewAll, err := readRequestHistory(t.Context(), repo.db, url.Values{"view": {"traces"}, "hours": {"1"}, "includePings": {"1"}})
	if err != nil || len(viewAll.Traces) != 2 {
		t.Fatalf("includePings=1 expected 2 traces, got %d (err=%v)", len(viewAll.Traces), err)
	}

	// Default spans list must exclude 'stage' spans from default count; kind=stage allowed.
	_, stage := g.beginSpan(ctx, requestRecord{Kind: "stage", Operation: "cos_put"})
	stage.finish(200)
	_, plain := g.beginSpan(ctx, requestRecord{Kind: "worker", Operation: "POST event"})
	plain.finish(200)
	g.monitor.flush(t.Context())
	spansDefault, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"1"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range spansDefault.Records {
		var r requestRecord
		_ = json.Unmarshal(raw, &r)
		if r.Kind == "stage" {
			t.Fatalf("stage span leaked into default spans list: %+v", r)
		}
	}
	spansStage, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"1"}, "kind": {"stage"}})
	if err != nil || spansStage.Count != 1 {
		t.Fatalf("kind=stage count=%d err=%v", spansStage.Count, err)
	}

	// Head sampling: sampleRate=0 records nothing on entry spans, business still runs.
	g.monitor.sampleRate = 0
	g.monitor.sampleSet = true
	rctx, sRoot := g.beginSpan(t.Context(), requestRecord{Kind: "incoming", Operation: "GET /v1/bots"})
	_, sChild := g.beginSpan(rctx, requestRecord{Kind: "platform", Operation: "sendMessage (text)"})
	sChild.finish(200)
	sRoot.finish(200)
	if !sRoot.sampledOut || !sChild.sampledOut {
		t.Fatal("expected untraced spans under sampleRate=0")
	}
	g.monitor.flush(t.Context())
	zeroPage, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"1"}, "operation": {"GET /v1/bots"}})
	if err != nil || zeroPage.Count != 0 {
		t.Fatalf("sampled-out spans must not persist: count=%d err=%v", zeroPage.Count, err)
	}

	// Attributes sanitized size and event filtering.
	byID := map[string]requestRecord{}
	detail, err := readRequestHistory(t.Context(), repo.db, url.Values{"requestId": {root.record.ID}})
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range detail.Records {
		var r requestRecord
		_ = json.Unmarshal(raw, &r)
		byID[r.ID] = r
	}
	got := byID[root.record.ID]
	if got.Attributes["gateway.warning.type"] != "span_attributes_limit_exceeded" {
		t.Fatalf("expected size limit warning attribute, got %+v", got.Attributes)
	}
	if len(got.Events) != 1 || got.Events[0].Name != "user.custom" {
		t.Fatalf("expected non-scalar event attr dropped and event kept: %+v", got.Events)
	}

	// W3C traceparent parser edge cases.
	if _, ok := parseTraceParent("00-00000000000000000000000000000000-0123456789abcdef-01"); ok {
		t.Fatal("all-zero trace id must be rejected")
	}
	tp, ok := parseTraceParent("00-0123456789abcdef0123456789abcdef-0123456789abcdef-01")
	if !ok || tp.traceID != "0123456789abcdef0123456789abcdef" {
		t.Fatalf("valid traceparent rejected: %+v %v", tp, ok)
	}
}

func TestTracesViewCursorPagination(t *testing.T) {
	repo, err := openRepository(":memory:", "test-master-key-trace-cursor")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	base := time.Now().Add(-time.Minute).UnixMilli()
	batch := make([]requestRecord, 105)
	for i := range batch {
		id := fmt.Sprintf("00000000-0000-0000-0000-%012d", i+1)
		traceID := fmt.Sprintf("11111111-1111-1111-1111-%012d", i+1)
		d := float64(10 + i%5)
		batch[i] = requestRecord{ID: id, RequestID: id, TraceID: traceID, Kind: "incoming",
			Operation: "POST /webhooks/qq/x", Outcome: "ok", DurationMS: &d, StartedAt: base + int64(i)*10}
	}
	if err := writeRequestHistory(t.Context(), repo.db, batch); err != nil {
		t.Fatal(err)
	}
	p1, err := readRequestHistory(t.Context(), repo.db, url.Values{"view": {"traces"}, "hours": {"1"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(p1.Traces) != 100 || p1.NextCursor == nil {
		t.Fatalf("page1 len=%d nextCursor=%v", len(p1.Traces), p1.NextCursor)
	}
	p2, err := readRequestHistory(t.Context(), repo.db, url.Values{"view": {"traces"}, "hours": {"1"}, "cursor": {*p1.NextCursor}})
	if err != nil {
		t.Fatal(err)
	}
	if len(p2.Traces) != 5 || p2.NextCursor != nil {
		t.Fatalf("page2 len=%d nextCursor=%v", len(p2.Traces), p2.NextCursor)
	}
	seen := map[string]bool{}
	for _, tr := range p1.Traces {
		seen[tr.TraceID] = true
	}
	for _, tr := range p2.Traces {
		if seen[tr.TraceID] {
			t.Fatalf("trace %s duplicated across pages", tr.TraceID)
		}
		seen[tr.TraceID] = true
	}
}

func TestTracesViewOutcomeFilterMatchesSummaryAndSpans(t *testing.T) {
	repo, err := openRepository(":memory:", "test-master-key-trace-outcome")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	base := time.Now().Add(-time.Minute).UnixMilli()
	mk := func(id, traceID, op string, dur float64, outcome string) requestRecord {
		return requestRecord{ID: id, RequestID: id, TraceID: traceID, Kind: "incoming", Operation: op,
			Outcome: outcome, DurationMS: &dur, StartedAt: base, Platform: "qq"}
	}
	batch := []requestRecord{
		mk("t1-root", "trace-ok-1", "POST /webhooks/qq/b", 100, "ok"),
		mk("t2-root", "trace-err-2", "POST /webhooks/qq/b", 200, "error"),
	}
	if err := writeRequestHistory(t.Context(), repo.db, batch); err != nil {
		t.Fatal(err)
	}
	// operation filter must select matching trace and summary cards agree with returned rows.
	okPage, err := readRequestHistory(t.Context(), repo.db, url.Values{"view": {"traces"}, "hours": {"1"}, "outcome": {"ok"}})
	if err != nil {
		t.Fatal(err)
	}
	if okPage.Count != 1 || okPage.Errors != 0 || len(okPage.Traces) != 1 || okPage.Traces[0].TraceID != "trace-ok-1" {
		t.Fatalf("outcome=ok expected count=1 traces=1 (trace-ok-1), got count=%d errors=%d traces=%d", okPage.Count, okPage.Errors, len(okPage.Traces))
	}
	if okPage.P50 == nil || *okPage.P50 != 100 {
		t.Fatalf("outcome=ok expected wall P50=100 (full trace span), got %v", okPage.P50)
	}
	errPage, err := readRequestHistory(t.Context(), repo.db, url.Values{"view": {"traces"}, "hours": {"1"}, "outcome": {"error"}})
	if err != nil || errPage.Count != 1 || len(errPage.Traces) != 1 || errPage.Traces[0].TraceID != "trace-err-2" {
		t.Fatalf("outcome=error got count=%d traces=%d err=%v", errPage.Count, len(errPage.Traces), err)
	}
}

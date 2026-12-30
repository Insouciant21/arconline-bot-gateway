package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestReadRequestHistoryPercentilesAndBreakdown(t *testing.T) {
	repo, err := openRepository(":memory:", "test-master-key-monitor")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()

	base := time.Now().Add(-time.Hour).UnixMilli()
	mk := func(id string, kind, op, outcome string, dur float64) requestRecord {
		d := dur
		return requestRecord{ID: id, RequestID: id, TraceID: "trace-1", Kind: kind, Operation: op,
			Outcome: outcome, DurationMS: &d, StartedAt: base + int64(dur), Platform: "qq"}
	}
	batch := []requestRecord{
		mk("00000000-0000-0000-0000-000000000001", "incoming", "POST /webhooks/{platform}/{botId}", "ok", 10),
		mk("00000000-0000-0000-0000-000000000002", "worker", "POST event", "ok", 20),
		mk("00000000-0000-0000-0000-000000000003", "platform", "sendMessage (image)", "ok", 5000),
		mk("00000000-0000-0000-0000-000000000004", "platform", "sendMessage (image)", "ok", 7000),
		mk("00000000-0000-0000-0000-000000000005", "incoming", "POST /v1/replies", "running", 0),
	}
	// Give the running record no duration, like live running spans.
	batch[4].DurationMS = nil
	if err := writeRequestHistory(t.Context(), repo.db, batch); err != nil {
		t.Fatal(err)
	}

	page, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"2"}})
	if err != nil {
		t.Fatal(err)
	}
	// Completed durations: [10, 20, 5000, 7000] -> P50 = 20 (index (4+1)/2 = 2), P95 = 7000.
	if page.P50 == nil || *page.P50 != 20 || page.P95 == nil || *page.P95 != 7000 {
		t.Fatalf("overall percentiles: p50=%v p95=%v", page.P50, page.P95)
	}
	if page.Count != 5 || page.InProgress != 1 {
		t.Fatalf("count=%d inProgress=%d", page.Count, page.InProgress)
	}
	if len(page.ByKind) != 4 {
		t.Fatalf("byKind len=%d", len(page.ByKind))
	}
	if page.ByKind[3].Kind != "platform" || page.ByKind[3].P95 == nil || *page.ByKind[3].P95 != 7000 {
		t.Fatalf("platform stats=%+v", page.ByKind[3])
	}

	// Filtering by kind must not erase the other kinds from byKind.
	filtered, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"2"}, "kind": {"platform"}})
	if err != nil {
		t.Fatal(err)
	}
	if filtered.Count != 2 || filtered.P50 == nil || *filtered.P50 != 5000 {
		t.Fatalf("filtered count=%d p50=%v", filtered.Count, filtered.P50)
	}
	var workerStats *historyKindStats
	for i := range filtered.ByKind {
		if filtered.ByKind[i].Kind == "worker" {
			workerStats = &filtered.ByKind[i]
		}
	}
	if workerStats == nil || workerStats.Count != 1 {
		t.Fatalf("worker stats missing under kind=platform: %+v", filtered.ByKind)
	}

	byOp, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"2"}, "operation": {"sendMessage (image)"}})
	if err != nil {
		t.Fatal(err)
	}
	if byOp.Count != 2 || byOp.P50 == nil || *byOp.P50 != 5000 {
		t.Fatalf("operation filter count=%d p50=%v", byOp.Count, byOp.P50)
	}
	foundOp := false
	for _, op := range byOp.Operations {
		if op == "POST /v1/replies" {
			foundOp = true
		}
	}
	if !foundOp {
		t.Fatalf("operations list missing values: %v", byOp.Operations)
	}

	// Single completed row must populate both P50 and P95 without error.
	single, err := readRequestHistory(t.Context(), repo.db, url.Values{"hours": {"2"}, "kind": {"worker"}})
	if err != nil || single.P50 == nil || single.P95 == nil || *single.P50 != 20 || *single.P95 != 20 {
		t.Fatalf("single row percentiles: %+v err=%v", single, err)
	}
}

func TestQQMediaTimingsRecordFallbackAndChunkedStages(t *testing.T) {
	t.Run("gateway_url fallback to base64", func(t *testing.T) {
		var base64Called atomic.Bool
		mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/app/getAppAccessToken":
				writeJSON(w, 200, map[string]any{"access_token": "token", "expires_in": "7200"})
			case r.URL.Path == "/v2/users/u1/files":
				raw, _ := io.ReadAll(r.Body)
				var body map[string]any
				_ = json.Unmarshal(raw, &body)
				if body["file_data"] != nil {
					base64Called.Store(true)
					writeJSON(w, 200, map[string]any{"file_info": "INFO_B64"})
					return
				}
				writeJSON(w, 400, map[string]any{"code": 40093007})
			case r.URL.Path == "/v2/users/u1/messages":
				writeJSON(w, 200, map[string]any{"id": "m1"})
			default:
				t.Errorf("unexpected path %s", r.URL.Path)
			}
		}))
		defer mock.Close()

		repo, err := openRepository(":memory:", "test-master-key-qqmedia")
		if err != nil {
			t.Fatal(err)
		}
		defer repo.db.Close()
		store, err := newMediaStore(t.TempDir(), 1<<20, 10<<20, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		g := newGatewayService(repo, store, monitorMockQQClient(t, mock.URL))
		g.publicBase = "https://gw.example.test"
		t.Cleanup(store.close)

		entry, err := store.put("w1", "image/png", "pic.png", &staticReader{data: make([]byte, 2048)})
		if err != nil {
			t.Fatal(err)
		}
		worker := workerIdentity{id: "w1"}
		bot := botRecord{id: "b1", platform: "qq", createdAt: "c1", credentials: string(g.repo.encrypt(mustJSON(map[string]any{"appId": "a1", "clientSecret": "s1"})))}
		ctx, span := g.beginSpan(t.Context(), requestRecord{Kind: "platform", Operation: "sendMessage (image)"})
		msg := wireObject{
			property("type", "media"), property("mediaType", "image"),
			property("media", wireObject{property("mediaId", entry.id)}),
		}
		res := g.sendQQ(ctx, worker, bot, deliveryTarget{scene: "c2c", conversation: "u1"}, msg, func() apiResponse { return apiResponse{} })
		span.finishPlatform(res)
		if res.status != 200 || !base64Called.Load() {
			t.Fatalf("status=%d base64Called=%v body=%v", res.status, base64Called.Load(), res.body)
		}

		g.monitor.flush(t.Context())
		page, err := readRequestHistory(t.Context(), repo.db, url.Values{})
		if err != nil || len(page.Records) == 0 {
			t.Fatalf("history err=%v", err)
		}
		var rec requestRecord
		if err := json.Unmarshal(page.Records[0], &rec); err != nil {
			t.Fatal(err)
		}
		if rec.MediaPath != "base64" || rec.MediaBytes != 2048 || rec.MediaFallback == "" {
			t.Fatalf("media info: path=%q bytes=%d fallback=%q", rec.MediaPath, rec.MediaBytes, rec.MediaFallback)
		}
		if rec.Timings["gateway_url"] <= 0 || rec.Timings["base64"] <= 0 || rec.Timings["open_media"] < 0 {
			t.Fatalf("timings=%v", rec.Timings)
		}
		if rec.HTTPStatus == nil || *rec.HTTPStatus != 200 {
			t.Fatalf("platform success HTTPStatus=%v", rec.HTTPStatus)
		}
	})

	t.Run("external file chunked upload with retry", func(t *testing.T) {
		var uploads atomic.Int32
		mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/app/getAppAccessToken":
				writeJSON(w, 200, map[string]any{"access_token": "token", "expires_in": "7200"})
			case r.URL.Path == "/file.bin" && r.Method == http.MethodGet:
				w.Header().Set("Content-Type", "application/octet-stream")
				_, _ = w.Write(make([]byte, 4096))
			case r.URL.Path == "/v2/groups/g1/upload_prepare":
				writeJSON(w, 200, map[string]any{
					"upload_id":     "up-1",
					"parts":         []map[string]any{{"index": 1, "presigned_url": "https://cos.example.com/p1", "block_size": "4096"}},
					"upload_config": map[string]any{"concurrency": 1, "retry_delay": 0.002},
				})
			case r.URL.Path == "/p1" && r.Method == http.MethodPut:
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(200)
			case r.URL.Path == "/v2/groups/g1/upload_part_finish":
				writeJSON(w, 200, map[string]any{})
			case r.URL.Path == "/v2/groups/g1/files":
				if uploads.Add(1) == 1 {
					writeJSON(w, 503, map[string]any{"code": 50000000})
					return
				}
				writeJSON(w, 200, map[string]any{"file_info": "INFO_CHUNK"})
			case r.URL.Path == "/v2/groups/g1/messages":
				writeJSON(w, 200, map[string]any{"id": "m2"})
			default:
				t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			}
		}))
		defer mock.Close()

		repo, err := openRepository(":memory:", "test-master-key-chunk")
		if err != nil {
			t.Fatal(err)
		}
		defer repo.db.Close()
		store, err := newMediaStore(t.TempDir(), 1<<20, 10<<20, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(store.close)
		g := newGatewayService(repo, store, monitorMockQQClient(t, mock.URL))
		ctx, span := g.beginSpan(t.Context(), requestRecord{Kind: "platform", Operation: "sendMessage (file)"})
		msg := wireObject{
			property("type", "media"), property("mediaType", "file"),
			property("media", wireObject{property("url", "https://cdn.example.com/file.bin")}),
		}
		res := g.sendQQ(ctx, workerIdentity{id: "w1"}, botRecord{id: "b1", platform: "qq", createdAt: "c1", credentials: string(g.repo.encrypt(mustJSON(map[string]any{"appId": "a1", "clientSecret": "s1"})))},
			deliveryTarget{scene: "group", conversation: "g1"}, msg, func() apiResponse { return apiResponse{} })
		span.finishPlatform(res)
		if res.status != 200 {
			t.Fatalf("status=%d body=%v", res.status, res.body)
		}

		g.monitor.flush(t.Context())
		page, err := readRequestHistory(t.Context(), repo.db, url.Values{"kind": {"platform"}})
		if err != nil || len(page.Records) != 1 {
			t.Fatalf("records=%d err=%v", len(page.Records), err)
		}
		var rec requestRecord
		if err := json.Unmarshal(page.Records[0], &rec); err != nil {
			t.Fatal(err)
		}
		if rec.MediaPath != "chunked" || rec.MediaBytes != 4096 || rec.UploadParts != 1 || rec.UploadConcurrency != 1 {
			t.Fatalf("media info: %+v", rec)
		}
		for _, key := range []string{"download_external", "upload_prepare", "upload_parts", "upload_merge", "send_message", "retry_wait"} {
			if rec.Timings[key] <= 0 {
				t.Fatalf("missing timing %q in %v", key, rec.Timings)
			}
		}
		if rec.Retries < 1 {
			t.Fatalf("expected retries >= 1, got %d", rec.Retries)
		}
	})
}

func monitorMockQQClient(t *testing.T, rawURL string) *qqClient {
	t.Helper()
	mock, err := url.Parse(rawURL)
	if err != nil || mock.Scheme != "http" || mock.Hostname() != "127.0.0.1" {
		t.Fatal("expected a local HTTP mock origin", err)
	}
	q := newQQClient()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	t.Cleanup(transport.CloseIdleConnections)
	rewrite := roundTripFuncMonitor(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Hostname() {
		case "api.bot.qq.com", "bots.qq.com", "cos.example.com", "cdn.example.com":
			cloned := r.Clone(r.Context())
			cloned.URL.Scheme, cloned.URL.Host, cloned.Host = mock.Scheme, mock.Host, mock.Host
			return transport.RoundTrip(cloned)
		default:
			return nil, errors.New("unexpected mock request host")
		}
	})
	q.api.Transport = rewrite
	q.public.Transport = rewrite
	return q
}

type roundTripFuncMonitor func(*http.Request) (*http.Response, error)

func (f roundTripFuncMonitor) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type staticReader struct {
	data []byte
	off  int
}

func (r *staticReader) Read(p []byte) (int, error) {
	if r.off >= len(r.data) {
		return 0, io.EOF
	}
	n := copy(p, r.data[r.off:])
	r.off += n
	return n, nil
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func TestConcurrentTimingsAndFlush(t *testing.T) {
	repo, err := openRepository(":memory:", "test-master-key-race")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	g := newGatewayService(repo, nil, monitorMockQQClient(t, "http://127.0.0.1:1"))
	ctx, span := g.beginSpan(t.Context(), requestRecord{Kind: "platform", Operation: "sendMessage (image)"})

	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
				g.monitor.flush(ctx)
			}
		}
	}()
	var group sync.WaitGroup
	for i := 0; i < 8; i++ {
		group.Go(func() {
			for j := 0; j < 200; j++ {
				addTiming(ctx, "upload_parts", time.Millisecond)
			}
		})
	}
	group.Wait()
	close(stop)
	<-done
	span.finish(200)
	g.monitor.flush(t.Context())
}

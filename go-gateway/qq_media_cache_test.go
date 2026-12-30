package main

import (
	"bytes"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type qqCacheMock struct {
	filesCalls   atomic.Int32
	msgCalls     atomic.Int32
	fileBodies   [][]byte
	msgBodies    [][]byte
	fileHandler  func(call int, body map[string]any) (int, map[string]any)
	msgHandler   func(call int, body map[string]any) (int, map[string]any)
	usersPaths   []string
	mu           sync.Mutex
	serveGateway http.Handler
}

func (m *qqCacheMock) server(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		switch {
		case r.URL.Path == "/app/getAppAccessToken":
			writeJSON(w, 200, map[string]any{"access_token": "tok", "expires_in": "7200"})
		case strings.HasSuffix(r.URL.Path, "/files"):
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			call := int(m.filesCalls.Add(1))
			m.mu.Lock()
			m.fileBodies = append(m.fileBodies, raw)
			m.usersPaths = append(m.usersPaths, r.URL.Path)
			m.mu.Unlock()
			if m.fileHandler != nil {
				st, resp := m.fileHandler(call, body)
				writeJSON(w, st, resp)
				return
			}
			writeJSON(w, 200, map[string]any{"file_info": fmt.Sprintf("FI_%d", call), "ttl": 86400})
		case strings.HasSuffix(r.URL.Path, "/messages"):
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			call := int(m.msgCalls.Add(1))
			m.mu.Lock()
			m.msgBodies = append(m.msgBodies, raw)
			m.mu.Unlock()
			if m.msgHandler != nil {
				st, resp := m.msgHandler(call, body)
				writeJSON(w, st, resp)
				return
			}
			writeJSON(w, 200, map[string]any{"id": fmt.Sprintf("msg-%d", call)})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(500)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func setupQQCacheGateway(t *testing.T, mock *qqCacheMock) (*gateway, botRecord, workerIdentity) {
	t.Helper()
	srv := mock.server(t)
	repo, err := openRepository(":memory:", "test-master-key-qq-cache")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = repo.db.Close() })
	store, err := newMediaStore(t.TempDir(), 50<<20, 100<<20, 10*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.close)
	g := newGatewayService(repo, store, qqCacheMockClient(t, srv.URL))
	now := time.Now().UTC().Format(apiTimeLayout)
	enc := g.repo.encrypt([]byte(`{"appId":"app-cache-1","clientSecret":"secret-1"}`))
	if _, err := g.repo.db.Exec(`INSERT INTO bots(id, platform, label, credentials_enc, enabled, created_at, updated_at)
		VALUES ('b-cache', 'qq', 'cache bot', ?, 1, ?, ?)`, enc, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := g.repo.db.Exec(`INSERT INTO workers (id, name, signing_secret_enc, api_token_hash, enabled, created_at, updated_at)
		VALUES ('w-cache', 'worker', '', 'tokhash', 1, ?, ?)`, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := g.repo.db.Exec(`INSERT INTO grants (bot_id, worker_id, enabled, inbound_mode, allowed_scenes_json, allow_proactive, proactive_scenes_json, priority, created_at, updated_at)
		VALUES ('b-cache', 'w-cache', 1, 'default', '["c2c","group"]', 1, '["c2c","group"]', 100, ?, ?)`, now, now); err != nil {
		t.Fatal(err)
	}
	bot, err := g.repo.bot(t.Context(), "b-cache")
	if err != nil {
		t.Fatal(err)
	}
	return g, bot, workerIdentity{id: "w-cache", tokenHash: "tokhash"}
}

func newReplyToken(bot botRecord, workerID string, maxMessages int) replyToken {
	return replyToken{
		Version: 1, SessionID: "sess-" + fmt.Sprint(time.Now().UnixNano()), BotID: bot.id, Platform: "qq",
		WorkerID: workerID, Scene: "c2c", ConversationID: "user-openid-1", EventID: "evt-1",
		ExpiresAt: time.Now().Add(5 * time.Minute).UnixMilli(), MaxMessages: maxMessages,
	}
}

func putTestMedia(t *testing.T, g *gateway, workerID string, data []byte) string {
	t.Helper()
	entry, err := g.media.put(workerID, "image/png", "pic.png", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return entry.id
}

func TestQQMediaFileInfoCacheHitAndIsolation(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	mediaID := putTestMedia(t, g, worker.id, []byte("shared-image-bytes"))

	tok1 := newReplyToken(bot, worker.id, 10)
	r1 := g.sendReply(t.Context(), worker, tok1, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if r1.status != 200 {
		t.Fatalf("first reply failed: %+v", r1)
	}
	tok2 := newReplyToken(bot, worker.id, 10)
	r2 := g.sendReply(t.Context(), worker, tok2, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if r2.status != 200 {
		t.Fatalf("second reply failed: %+v", r2)
	}
	// Preupload happens outside the lock once (miss); second reply hits cache (0 uploads).
	if mock.filesCalls.Load() != 1 || mock.msgCalls.Load() != 2 {
		t.Fatalf("filesCalls=%d msgCalls=%d; want 1 upload, 2 messages", mock.filesCalls.Load(), mock.msgCalls.Load())
	}

	// Different scene (group vs c2c) must not share c2c file_info.
	tok3 := newReplyToken(bot, worker.id, 10)
	tok3.Scene, tok3.ConversationID = "group", "group-openid-2"
	r3 := g.sendReply(t.Context(), worker, tok3, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if r3.status != 200 || mock.filesCalls.Load() != 2 {
		t.Fatalf("group scene must upload separately: status=%v files=%d", r3.status, mock.filesCalls.Load())
	}
	for _, p := range mock.usersPaths {
		if !strings.HasPrefix(p, "/v2/users/") && !strings.HasPrefix(p, "/v2/groups/") {
			t.Fatalf("unexpected upload path %s", p)
		}
	}
}

func TestQQMediaExpiredCacheTriggersOneRefreshOnlyOn304080(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	mediaID := putTestMedia(t, g, worker.id, []byte("cache-expiry-check"))
	creds, _ := g.repo.credentials(bot.credentials)

	// Seed cache directly (no preupload call ambiguity)
	key := qqMediaCacheKey{appID: creds.AppID, scene: "c2c", fileType: 1, md5: func() string {
		m, _ := mediaMD5ForBytes([]byte("cache-expiry-check"))
		return m
	}(), size: int64(len("cache-expiry-check"))}
	g.storeQQFileInfo(key, "STALE_HANDLE", 3600)

	var lastSeq int64
	mock.msgHandler = func(call int, body map[string]any) (int, map[string]any) {
		lastSeq = int64(body["msg_seq"].(float64))
		if call == 1 {
			return 400, map[string]any{"code": 304080, "message": "file_info expired"}
		}
		return 200, map[string]any{"id": "after-refresh"}
	}
	tok := newReplyToken(bot, worker.id, 10)
	// Disable preupload cache pollution: preupload will hit STALE_HANDLE too; after 304080 inside sendQQ it refreshes.
	res := g.sendReply(t.Context(), worker, tok, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if res.status != 200 || lastSeq != 1 {
		t.Fatalf("status=%v lastSeq=%v (want resend with original msg_seq=1)", res.status, lastSeq)
	}
	if mock.msgCalls.Load() != 2 || mock.filesCalls.Load() != 1 {
		t.Fatalf("msgCalls=%d filesCalls=%d (want 2 msg attempts, 1 fresh upload)", mock.msgCalls.Load(), mock.filesCalls.Load())
	}
	// Cache must now hold refreshed handle
	if got, ok := g.cachedQQFileInfo(key); !ok || got == "STALE_HANDLE" {
		t.Fatalf("cache not updated after refresh: %q ok=%v", got, ok)
	}
}

func TestQQMediaQuotaErrorDoesNotRefreshOrRetry(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	mediaID := putTestMedia(t, g, worker.id, []byte("quota-test-bytes"))

	// Preupload will upload once; make /messages fail with quota 40093002 (not 304080).
	mock.msgHandler = func(call int, body map[string]any) (int, map[string]any) {
		return 400, map[string]any{"code": 40093002, "message": "超过今天发送文件容量上限"}
	}
	tok := newReplyToken(bot, worker.id, 10)
	res := g.sendReply(t.Context(), worker, tok, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if res.status == 200 {
		t.Fatalf("expected quota rejection, got 200")
	}
	if mock.filesCalls.Load() != 1 || mock.msgCalls.Load() != 1 {
		t.Fatalf("quota error must NOT trigger reupload or retry: files=%d msgs=%d", mock.filesCalls.Load(), mock.msgCalls.Load())
	}
}

func TestQQMediaUnknownDeliveryNeverResends(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	mediaID := putTestMedia(t, g, worker.id, []byte("unknown-delivery-bytes"))
	mock.msgHandler = func(call int, body map[string]any) (int, map[string]any) {
		// HTTP 202 means message under review (delivery unknown, never retried by qq.request).
		return 202, map[string]any{"code": 400, "message": "in review"}
	}
	tok := newReplyToken(bot, worker.id, 10)
	res := g.sendReply(t.Context(), worker, tok, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if !res.unknown || mock.msgCalls.Load() != 1 || mock.filesCalls.Load() != 1 {
		t.Fatalf("unknown delivery resent! res=%+v msgs=%d files=%d", res, mock.msgCalls.Load(), mock.filesCalls.Load())
	}
}

func TestPreuploadRunsOutsideSessionLock(t *testing.T) {
	mock := &qqCacheMock{}
	gate := make(chan struct{})
	started := make(chan struct{}, 8)
	mock.fileHandler = func(call int, body map[string]any) (int, map[string]any) {
		started <- struct{}{}
		<-gate
		return 200, map[string]any{"file_info": fmt.Sprintf("FI_PAR_%d", call), "ttl": 86400}
	}
	g, bot, worker := setupQQCacheGateway(t, mock)

	// Send 3 distinct images concurrently into the same session via sendReply (which preuploads before session lock).
	var wg sync.WaitGroup
	results := make([]apiResponse, 3)
	for i := 0; i < 3; i++ {
		mediaID := putTestMedia(t, g, worker.id, []byte(fmt.Sprintf("distinct-image-%d", i)))
		wg.Go(func() {
			tok := newReplyToken(bot, worker.id, 10)
			tok.SessionID = "shared-session"
			tok.EventID = fmt.Sprintf("evt-%d", i)
			results[i] = g.sendReply(t.Context(), worker, tok, wireObject{
				property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)}),
			}, "", true)
		})
	}
	// All 3 uploads must start before we release the gate -> proves parallel uploads outside session_lock.
	timeout := time.After(3 * time.Second)
	for i := 0; i < 3; i++ {
		select {
		case <-started:
		case <-timeout:
			t.Fatal("uploads did not run in parallel outside session lock")
		}
	}
	close(gate)
	wg.Wait()
	for i, r := range results {
		if r.status != 200 {
			t.Fatalf("result %d failed: %+v", i, r)
		}
	}
	// Sequence numbers allocated under lock must be 1, 2, 3 in some order without duplicates.
	seqs := map[int64]bool{}
	mock.mu.Lock()
	for _, raw := range mock.msgBodies {
		var b map[string]any
		_ = json.Unmarshal(raw, &b)
		seqs[int64(b["msg_seq"].(float64))] = true
	}
	mock.mu.Unlock()
	if len(seqs) != 3 || !seqs[1] || !seqs[2] || !seqs[3] {
		t.Fatalf("msg_seq not serialized properly: %v", seqs)
	}
}

func TestPreuploadRespectsRevokedGrantAndQuota(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	mediaID := putTestMedia(t, g, worker.id, []byte("auth-check-bytes"))

	// Revoke grant: preupload must NOT touch QQ, and sendReply must reject with 403.
	if _, err := g.repo.db.Exec("UPDATE grants SET enabled = 0 WHERE bot_id = ? AND worker_id = ?", bot.id, worker.id); err != nil {
		t.Fatal(err)
	}
	tok := newReplyToken(bot, worker.id, 10)
	res := g.sendReply(t.Context(), worker, tok, wireObject{property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)})}, "", true)
	if res.status != 403 || mock.filesCalls.Load() != 0 || mock.msgCalls.Load() != 0 {
		t.Fatalf("revoked grant still uploaded: status=%d files=%d msgs=%d", res.status, mock.filesCalls.Load(), mock.msgCalls.Load())
	}
}

func mediaMD5ForBytes(b []byte) (string, error) {
	sum := md5.Sum(b)
	return hex.EncodeToString(sum[:]), nil
}

func TestPreuploadFailureStillDeliversViaNormalSend(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	mediaID := putTestMedia(t, g, worker.id, []byte("flaky-first-upload"))

	var filesN atomic.Int32
	mock.fileHandler = func(call int, body map[string]any) (int, map[string]any) {
		if filesN.Add(1) == 1 {
			// First upload attempt (preupload outside lock) fails transiently.
			return 503, map[string]any{"code": 50000000, "message": "temporary"}
		}
		return 200, map[string]any{"file_info": "FI_RECOVERED", "ttl": 86400}
	}
	tok := newReplyToken(bot, worker.id, 10)
	res := g.sendReply(t.Context(), worker, tok, wireObject{
		property("type", "media"), property("mediaType", "image"), property("media", wireObject{property("mediaId", mediaID)}),
	}, "", true)
	// Delivery might succeed via retryUpload inside uploadDirect? qqDirectMedia passes upload=true to q.post
	// so 5xx on /files returns retryable 503 (DELIVERY_RETRYABLE) without internal retry. Then in-lock send retries and succeeds.
	if res.status != 200 {
		t.Fatalf("expected recovery after preupload failure, got status=%d body=%v", res.status, res.body)
	}
	if mock.msgCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 message sent, got %d", mock.msgCalls.Load())
	}
}

func qqCacheMockClient(t *testing.T, rawURL string) *qqClient {
	t.Helper()
	mock, err := url.Parse(rawURL)
	if err != nil || mock.Scheme != "http" || mock.Hostname() != "127.0.0.1" {
		t.Fatal("expected local HTTP mock origin")
	}
	q := newQQClient()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	t.Cleanup(transport.CloseIdleConnections)
	rewrite := func(r *http.Request) (*http.Response, error) {
		switch r.URL.Hostname() {
		case "api.bot.qq.com", "bots.qq.com", "cos.example.com":
			cloned := r.Clone(r.Context())
			cloned.URL.Scheme, cloned.URL.Host, cloned.Host = mock.Scheme, mock.Host, mock.Host
			return transport.RoundTrip(cloned)
		default:
			return nil, errors.New("unexpected mock request host")
		}
	}
	q.api.Transport = roundTripperCacheFunc(rewrite)
	q.public.Transport = roundTripperCacheFunc(rewrite)
	return q
}

type roundTripperCacheFunc func(*http.Request) (*http.Response, error)

func (f roundTripperCacheFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

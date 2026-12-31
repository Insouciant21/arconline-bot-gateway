package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"
)

type uploadFinishMock struct {
	mu                 sync.Mutex
	parts              int
	concurrency        int
	slotsActive        int
	slotsMax           int
	partInFlight       map[int]bool
	partPutDone        map[int]bool
	partFinDone        map[int]bool
	finishedOK         map[int]bool
	violation          string
	mergeCalls         int
	mergeBefore        int
	finAttempts        map[int]int
	cosAttempts        map[int]int
	finDelay           time.Duration
	retryablePart      int // part returns 40093001 until attempt > retryableUntil
	retryableUntil     int
	alwaysRetryPart    int
	permanentPart2     bool
	receivedMD5ByIndex map[int]string
}

func (m *uploadFinishMock) handler(t *testing.T) http.Handler {
	m.mu.Lock()
	if m.finishedOK == nil {
		m.finishedOK = make(map[int]bool)
		m.finAttempts = make(map[int]int)
		m.cosAttempts = make(map[int]int)
		m.partInFlight = make(map[int]bool)
		m.partPutDone = make(map[int]bool)
		m.partFinDone = make(map[int]bool)
		m.receivedMD5ByIndex = make(map[int]string)
	}
	m.mu.Unlock()

	mux := http.NewServeMux()
	mux.HandleFunc("/app/getAppAccessToken", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"access_token": "token", "expires_in": "7200"})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v2/users/u1/upload_prepare":
			list := make([]map[string]any, m.parts)
			for i := range m.parts {
				list[i] = map[string]any{
					"index":         i + 1,
					"presigned_url": fmt.Sprintf("https://cos.example.com/cos/%d", i+1),
					"block_size":    "1024",
				}
			}
			writeJSON(w, 200, map[string]any{
				"upload_id":     "up-pipeline",
				"block_size":    "1024",
				"parts":         list,
				"upload_config": map[string]any{"concurrency": m.concurrency, "retry_delay": "1", "retry_timeout": "20"},
			})
		case r.Method == http.MethodPut && len(r.URL.Path) >= 6 && r.URL.Path[:5] == "/cos/":
			idx, err := strconv.Atoi(r.URL.Path[5:])
			if err != nil {
				w.WriteHeader(400)
				return
			}
			_, _ = io.ReadAll(r.Body)
			_ = r.Body.Close()
			m.mu.Lock()
			m.cosAttempts[idx]++
			if m.partInFlight[idx] {
				m.violation = fmt.Sprintf("part %d PUT started while already in flight", idx)
			}
			m.partInFlight[idx] = true
			m.slotsActive++
			if m.slotsActive > m.slotsMax {
				m.slotsMax = m.slotsActive
			}
			m.mu.Unlock()
			w.WriteHeader(200)
		case r.URL.Path == "/v2/users/u1/upload_part_finish":
			var body struct {
				PartIndex json.RawMessage `json:"part_index"`
				MD5       string          `json:"md5"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = r.Body.Close()
			partIndex := int(qqInt(body.PartIndex))
			m.mu.Lock()
			m.finAttempts[partIndex]++
			attempt := m.finAttempts[partIndex]
			if !m.partInFlight[partIndex] || m.partFinDone[partIndex] {
				m.violation = fmt.Sprintf("part %d finish outside active PUT slot", partIndex)
			}
			permanent := m.permanentPart2 && partIndex == 2
			retryOnce := partIndex == m.retryablePart && attempt <= m.retryableUntil || partIndex == m.alwaysRetryPart
			m.mu.Unlock()

			if m.finDelay > 0 {
				time.Sleep(m.finDelay)
			}
			m.mu.Lock()
			m.receivedMD5ByIndex[partIndex] = body.MD5
			if !permanent && !retryOnce {
				m.finishedOK[partIndex] = true
				m.partFinDone[partIndex] = true
				m.partInFlight[partIndex] = false
				m.slotsActive--
			}
			m.mu.Unlock()

			if permanent {
				writeJSON(w, 400, map[string]any{"code": 40093005})
				return
			}
			if retryOnce {
				writeJSON(w, 200, map[string]any{"code": 40093001})
				return
			}
			writeJSON(w, 200, map[string]any{"code": 0})
		case r.URL.Path == "/v2/users/u1/files":
			m.mu.Lock()
			m.mergeCalls++
			count := 0
			for _, ok := range m.finishedOK {
				if ok {
					count++
				}
			}
			m.mergeBefore = count
			m.mu.Unlock()
			writeJSON(w, 200, map[string]any{"file_info": "FILE_INFO_OK", "ttl": 3600})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	})
	return mux
}

func uploadFinishTestClient(t *testing.T, rawURL string) *qqClient {
	t.Helper()
	mock, err := url.Parse(rawURL)
	if err != nil || mock.Scheme != "http" || mock.Hostname() != "127.0.0.1" {
		t.Fatal("expected a local HTTP mock origin", err)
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
			return nil, errors.New("unexpected mock request host: " + r.URL.Hostname())
		}
	}
	q.api.Transport = roundTripFuncUploadFinish(rewrite)
	q.public.Transport = roundTripFuncUploadFinish(rewrite)
	return q
}

type roundTripFuncUploadFinish func(*http.Request) (*http.Response, error)

func (f roundTripFuncUploadFinish) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func newUploadFinishSource(t *testing.T, size int64) fileSource {
	t.Helper()
	f, err := os.CreateTemp(t.TempDir(), "part-src-*.bin")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	data := make([]byte, size)
	for i := range data {
		data[i] = byte(i*31 + 7)
	}
	if _, err := f.Write(data); err != nil {
		t.Fatal(err)
	}
	return fileSource{file: f, size: size}
}

func TestChunkedUploadSlotSerialPUTThenFinish(t *testing.T) {
	mockState := &uploadFinishMock{parts: 3, concurrency: 1, finDelay: 50 * time.Millisecond}
	srv := httptest.NewServer(mockState.handler(t))
	defer srv.Close()
	q := uploadFinishTestClient(t, srv.URL)
	source := newUploadFinishSource(t, 3*1024)

	repo, err := openRepository(":memory:", "test-master-key-upload-finish")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	g := newGatewayService(repo, nil, q)
	ctx, span := g.beginSpan(t.Context(), requestRecord{Kind: "platform", Operation: "prepareMedia (file)"})
	info, _, failure := q.uploadWithTTL(ctx, qqCredentials{AppID: "a1", ClientSecret: "s1"}, "/v2/users/u1", "a.zip", source, 4)
	span.finishPlatform(apiResponse{status: 200, body: wireObject{property("fileInfo", info)}})

	if failure != nil || info != "FILE_INFO_OK" {
		t.Fatalf("upload failed: info=%q failure=%+v", info, failure)
	}
	mockState.mu.Lock()
	defer mockState.mu.Unlock()
	if mockState.violation != "" {
		t.Fatal(mockState.violation)
	}
	if mockState.slotsMax != 1 {
		t.Fatalf("concurrency=1 must keep at most 1 part slot active, got %d", mockState.slotsMax)
	}
	if mockState.mergeCalls != 1 || mockState.mergeBefore != 3 {
		t.Fatalf("merge before all parts confirmed: calls=%d finishedAtMerge=%d", mockState.mergeCalls, mockState.mergeBefore)
	}
	if span.record.Timings["upload_parts"] <= 0 || span.record.Timings["upload_part_finish"] <= 0 || span.record.Timings["cos_put"] <= 0 {
		t.Fatalf("unexpected timings: %+v", span.record.Timings)
	}
	for i := 1; i <= 3; i++ {
		if mockState.finAttempts[i] != 1 || mockState.cosAttempts[i] != 1 {
			t.Fatalf("part %d cos=%d fin=%d, want 1 each", i, mockState.cosAttempts[i], mockState.finAttempts[i])
		}
		if len(mockState.receivedMD5ByIndex[i]) != 32 {
			t.Fatalf("part %d md5=%q", i, mockState.receivedMD5ByIndex[i])
		}
	}
}

func TestPartFinishBDHRetryUntilSuccessAndFailClosed(t *testing.T) {
	t.Run("40093001 retries beyond 4 attempts without re-PUT until deadline", func(t *testing.T) {
		mockState := &uploadFinishMock{parts: 3, concurrency: 1, retryablePart: 3, retryableUntil: 5}
		srv := httptest.NewServer(mockState.handler(t))
		defer srv.Close()
		q := uploadFinishTestClient(t, srv.URL)
		source := newUploadFinishSource(t, 3*1024)
		_, info, failure := uploadAllPartsTest(t, q, t.Context(), source, mockState.parts)
		if failure != nil || info != "FILE_INFO_OK" {
			t.Fatalf("info=%q failure=%+v", info, failure)
		}
		mockState.mu.Lock()
		defer mockState.mu.Unlock()
		if mockState.violation != "" {
			t.Fatal(mockState.violation)
		}
		if mockState.finAttempts[3] != 6 {
			t.Fatalf("expected part 3 finish attempted 6 times (5x 40093001 + 1 success), got %d", mockState.finAttempts[3])
		}
		if mockState.cosAttempts[3] != 1 {
			t.Fatalf("COS PUT must not be repeated on 40093001 finish retry, attempts=%d", mockState.cosAttempts[3])
		}
		if mockState.mergeBefore != 3 {
			t.Fatalf("merge called with only %d confirmed parts", mockState.mergeBefore)
		}
	})

	t.Run("persistent 40093001 bounded by ctx timeout and never merges", func(t *testing.T) {
		mockState := &uploadFinishMock{parts: 1, concurrency: 1, alwaysRetryPart: 1}
		srv := httptest.NewServer(mockState.handler(t))
		defer srv.Close()
		q := uploadFinishTestClient(t, srv.URL)
		source := newUploadFinishSource(t, 1024)
		ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
		defer cancel()
		_, _, failure := uploadAllPartsTest(t, q, ctx, source, 1)
		if failure == nil {
			t.Fatal("expected timeout failure on persistent 40093001")
		}
		mockState.mu.Lock()
		defer mockState.mu.Unlock()
		if mockState.mergeCalls != 0 {
			t.Fatalf("merge must not run when finish never succeeds (calls=%d)", mockState.mergeCalls)
		}
		if mockState.finAttempts[1] < 4 {
			t.Fatalf("expected repeated finish polling, got %d attempts", mockState.finAttempts[1])
		}
	})

	t.Run("permanent finish failure cancels remaining parts and never merges", func(t *testing.T) {
		mockState := &uploadFinishMock{parts: 6, concurrency: 1, finDelay: 40 * time.Millisecond, permanentPart2: true}
		srv := httptest.NewServer(mockState.handler(t))
		defer srv.Close()
		q := uploadFinishTestClient(t, srv.URL)
		source := newUploadFinishSource(t, 6*1024)
		_, _, failure := uploadAllPartsTest(t, q, t.Context(), source, 6)
		if failure == nil {
			t.Fatal("expected permanent upload_part_finish failure")
		}
		mockState.mu.Lock()
		defer mockState.mu.Unlock()
		if mockState.mergeCalls != 0 {
			t.Fatalf("merge must never run after part finish failure (calls=%d)", mockState.mergeCalls)
		}
		if mockState.finishedOK[2] {
			t.Fatal("part 2 should not be marked finished")
		}
	})
}

func uploadAllPartsTest(t *testing.T, q *qqClient, ctx context.Context, source fileSource, n int) (string, string, *deliveryError) {
	t.Helper()
	parts := make([]uploadPart, n)
	for i := range n {
		parts[i] = uploadPart{index: i + 1, url: "https://cos.example.com/cos/" + strconv.Itoa(i+1), offset: int64(i * 1024), size: 1024}
	}
	base := "/v2/users/u1"
	uploadID := "up-pipeline"
	creds := qqCredentials{AppID: "a1", ClientSecret: "s1"}
	for _, p := range parts {
		if failure := q.uploadPart(ctx, creds, base, uploadID, source, p, 15*time.Millisecond); failure != nil {
			return "", "", failure
		}
	}
	// Merge via /files endpoint path used by uploadWithTTL.
	res, failure := q.post(ctx, creds, base+"/files", map[string]any{"file_type": 4, "file_name": "a.zip", "upload_id": uploadID, "srv_send_msg": false}, true, time.Second)
	if failure != nil {
		return "", "", failure
	}
	return uploadID, res.FileInfo, nil
}

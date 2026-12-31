package main

import (
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type uploadFinishMock struct {
	mu                 sync.Mutex
	parts              int
	concurrency        int
	cosActive          int
	cosMax             int
	finActive          int
	finMax             int
	finishedOK         map[int]bool
	mergeCalls         int
	mergeBefore        int
	finAttempts        map[int]int
	finDelay           time.Duration
	cosDelay           time.Duration
	permanentPart2     bool
	retryableFirst3    bool
	receivedMD5ByIndex map[int]string
}

func (m *uploadFinishMock) handler(t *testing.T) http.Handler {
	m.mu.Lock()
	if m.finishedOK == nil {
		m.finishedOK = make(map[int]bool)
		m.finAttempts = make(map[int]int)
		m.receivedMD5ByIndex = make(map[int]string)
	}
	m.mu.Unlock()

	mux := http.NewServeMux()
	mux.HandleFunc("/app/getAppAccessToken", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"access_token": "token", "expires_in": "7200"})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/cos/"):
			m.mu.Lock()
			m.cosActive++
			if m.cosActive > m.cosMax {
				m.cosMax = m.cosActive
			}
			m.mu.Unlock()
			if m.cosDelay > 0 {
				time.Sleep(m.cosDelay)
			}
			_, err := io.ReadAll(r.Body)
			_ = r.Body.Close()
			m.mu.Lock()
			m.cosActive--
			m.mu.Unlock()
			if err != nil {
				w.WriteHeader(500)
				return
			}
			w.WriteHeader(200)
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
				"upload_config": map[string]any{"concurrency": m.concurrency, "retry_delay": 0.01, "retry_timeout": 30},
			})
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
			m.finActive++
			if m.finActive > m.finMax {
				m.finMax = m.finActive
			}
			m.receivedMD5ByIndex[partIndex] = body.MD5
			permanent := m.permanentPart2 && partIndex == 2
			retryOnce := m.retryableFirst3 && partIndex == 3 && attempt == 1
			m.mu.Unlock()

			if m.finDelay > 0 {
				time.Sleep(m.finDelay)
			}
			m.mu.Lock()
			m.finActive--
			if !permanent && !retryOnce {
				m.finishedOK[partIndex] = true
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

func newUploadFinishSource(t *testing.T, size int64) (fileSource, string) {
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
	sum := md5HexForTest(data)
	return fileSource{file: f, size: size}, sum
}

func TestChunkedUploadPipelinesFinishWithCOSPut(t *testing.T) {
	mockState := &uploadFinishMock{parts: 3, concurrency: 1, finDelay: 200 * time.Millisecond, cosDelay: 20 * time.Millisecond}
	srv := httptest.NewServer(mockState.handler(t))
	defer srv.Close()
	q := uploadFinishTestClient(t, srv.URL)
	source, _ := newUploadFinishSource(t, 3*1024)

	// Span context for timings.
	repo, err := openRepository(":memory:", "test-master-key-upload-finish")
	if err != nil {
		t.Fatal(err)
	}
	defer repo.db.Close()
	g := newGatewayService(repo, nil, q)
	ctx, span := g.beginSpan(t.Context(), requestRecord{Kind: "platform", Operation: "prepareMedia (file)"})
	started := time.Now()
	info, _, failure := q.uploadWithTTL(ctx, qqCredentials{AppID: "a1", ClientSecret: "s1"}, "/v2/users/u1", "a.zip", source, 4)
	elapsed := time.Since(started)
	span.finishPlatform(apiResponse{status: 200, body: wireObject{property("fileInfo", info)}})
	if failure != nil {
		t.Fatalf("upload failed: %+v", failure)
	}
	if info != "FILE_INFO_OK" {
		t.Fatalf("file_info=%q", info)
	}
	if span.record.Timings["upload_parts"] <= 0 || span.record.Timings["upload_part_finish"] < 550 || span.record.Timings["cos_put"] <= 0 {
		t.Fatalf("unexpected timings: %+v (wall=%v)", span.record.Timings, elapsed)
	}
	// Serial finish-after-put would take >= 3*200ms + 3*20ms + prepare/merge overhead (~660ms+).
	// Pipelined finish overlaps the three 200ms waits, so it must be well under serial floor.
	if elapsed >= 560*time.Millisecond {
		t.Fatalf("expected pipelined finish well below serial 3x200ms+ overhead, took %v", elapsed)
	}
	mockState.mu.Lock()
	defer mockState.mu.Unlock()
	if mockState.cosMax > 1 {
		t.Fatalf("COS concurrency exceeded upload_config concurrency=1: max=%d", mockState.cosMax)
	}
	if mockState.finMax < 2 {
		t.Fatalf("expected upload_part_finish to overlap (max >= 2), got %d", mockState.finMax)
	}
	if mockState.mergeCalls != 1 || mockState.mergeBefore != 3 {
		t.Fatalf("merge before all parts confirmed: calls=%d finishedAtMerge=%d", mockState.mergeCalls, mockState.mergeBefore)
	}
	f, _ := os.Open(source.file.Name())
	defer f.Close()
	full := make([]byte, source.size)
	_, _ = io.ReadFull(f, full)
	for i := 1; i <= 3; i++ {
		want := md5HexForTest(full[(i-1)*1024 : i*1024])
		if mockState.receivedMD5ByIndex[i] != want {
			t.Fatalf("part %d md5=%q want %q", i, mockState.receivedMD5ByIndex[i], want)
		}
	}
}

func TestChunkedUploadRetriesFinishWithoutReputAndFailsClosed(t *testing.T) {
	t.Run("transient finish retry reuses uploaded part digest", func(t *testing.T) {
		mockState := &uploadFinishMock{parts: 3, concurrency: 1, cosDelay: 5 * time.Millisecond, retryableFirst3: true}
		srv := httptest.NewServer(mockState.handler(t))
		defer srv.Close()
		q := uploadFinishTestClient(t, srv.URL)
		source, _ := newUploadFinishSource(t, 3*1024)
		info, _, failure := q.uploadWithTTL(t.Context(), qqCredentials{AppID: "a1", ClientSecret: "s1"}, "/v2/users/u1", "a.zip", source, 4)
		if failure != nil || info != "FILE_INFO_OK" {
			t.Fatalf("info=%q failure=%+v", info, failure)
		}
		mockState.mu.Lock()
		defer mockState.mu.Unlock()
		if mockState.finAttempts[3] != 2 {
			t.Fatalf("expected part 3 finish retried once, attempts=%d", mockState.finAttempts[3])
		}
		if mockState.mergeBefore != 3 {
			t.Fatalf("merge called with only %d confirmed parts", mockState.mergeBefore)
		}
	})

	t.Run("permanent finish failure cancels remaining parts and never merges", func(t *testing.T) {
		mockState := &uploadFinishMock{parts: 6, concurrency: 1, finDelay: 40 * time.Millisecond, permanentPart2: true}
		srv := httptest.NewServer(mockState.handler(t))
		defer srv.Close()
		q := uploadFinishTestClient(t, srv.URL)
		source, _ := newUploadFinishSource(t, 6*1024)
		_, _, failure := q.uploadWithTTL(t.Context(), qqCredentials{AppID: "a1", ClientSecret: "s1"}, "/v2/users/u1", "a.zip", source, 4)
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

func md5HexForTest(data []byte) string {
	sum := md5.Sum(data)
	return hex.EncodeToString(sum[:])
}

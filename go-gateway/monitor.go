package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type requestRecord struct {
	alertInstance     string
	ID                string             `json:"id"`
	RequestID         string             `json:"requestId"`
	TraceID           string             `json:"traceId"`
	ParentID          string             `json:"parentId,omitempty"`
	Kind              string             `json:"kind"`
	Operation         string             `json:"operation"`
	BotID             string             `json:"botId,omitempty"`
	WorkerID          string             `json:"workerId,omitempty"`
	Platform          string             `json:"platform,omitempty"`
	Scene             string             `json:"scene,omitempty"`
	StartedAt         int64              `json:"startedAt"`
	DurationMS        *float64           `json:"durationMs"`
	HTTPStatus        *int               `json:"httpStatus"`
	Outcome           string             `json:"outcome"`
	Code              string             `json:"code,omitempty"`
	Command           string             `json:"command,omitempty"`
	PlatformCode      int64              `json:"platformCode,omitempty"`
	PlatformTraceID   string             `json:"platformTraceId,omitempty"`
	DeliveryState     string             `json:"deliveryState,omitempty"`
	Retryable         *bool              `json:"retryable,omitempty"`
	RetryAfter        int64              `json:"retryAfterSeconds,omitempty"`
	Retries           int                `json:"retries,omitempty"`
	MessageCount      int                `json:"messageCount,omitempty"`
	AttachmentCount   int                `json:"attachmentCount,omitempty"`
	MediaType         string             `json:"mediaType,omitempty"`
	MediaBytes        int64              `json:"mediaBytes,omitempty"`
	MediaPath         string             `json:"mediaPath,omitempty"`
	MediaFallback     string             `json:"mediaFallback,omitempty"`
	UploadParts       int                `json:"uploadParts,omitempty"`
	UploadConcurrency int                `json:"uploadConcurrency,omitempty"`
	Timings           map[string]float64 `json:"timings,omitempty"`
}

const maxPendingRequests = 2000

type requestMonitor struct {
	db            *sql.DB
	mu            sync.Mutex
	flushMu       sync.Mutex
	order         []string
	pending       map[string]requestRecord
	dropped       uint64
	writeFailed   bool
	writeFailures uint64
	metrics       *gatewayMetrics
	alerts        *gatewayAlerts
}

func (m *requestMonitor) enqueue(record requestRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.pending[record.ID]; !exists {
		if len(m.pending) >= maxPendingRequests {
			m.dropped++
			return
		}
		m.order = append(m.order, record.ID)
	}
	if record.Timings != nil {
		copied := make(map[string]float64, len(record.Timings))
		for k, v := range record.Timings {
			copied[k] = v
		}
		record.Timings = copied
	}
	m.pending[record.ID] = record
}

func (m *requestMonitor) flush(ctx context.Context) {
	m.flushMu.Lock()
	defer m.flushMu.Unlock()
	m.mu.Lock()
	if len(m.order) == 0 {
		m.mu.Unlock()
		return
	}
	batch := make([]requestRecord, 0, len(m.order))
	for _, id := range m.order {
		batch = append(batch, m.pending[id])
	}
	clear(m.pending)
	m.order = m.order[:0]
	m.mu.Unlock()
	if err := writeRequestHistory(ctx, m.db, batch); err != nil {
		if !m.writeFailed {
			log.Print("could not write request history")
		}
		m.writeFailed = true
		if ctx.Err() == nil {
			m.alerts.observe("history_sqlite", "", "SQLITE_WRITE_FAILED", true, 3)
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		m.writeFailures++
		for _, record := range batch {
			if _, exists := m.pending[record.ID]; exists {
				continue
			}
			if len(m.pending) >= maxPendingRequests {
				m.dropped++
				continue
			}
			m.order = append(m.order, record.ID)
			m.pending[record.ID] = record
		}
		return
	}
	m.writeFailed = false
	m.alerts.observe("history_sqlite", "", "", false, 3)
}

func (m *requestMonitor) run(ctx context.Context) {
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			m.flush(ctx)
		}
	}
}

type requestSpanKey struct{}

type requestSpan struct {
	mu      sync.Mutex
	record  requestRecord
	started time.Time
	monitor *requestMonitor
}

func contextSpan(ctx context.Context) *requestSpan {
	span, _ := ctx.Value(requestSpanKey{}).(*requestSpan)
	return span
}

func (g *gateway) beginSpan(ctx context.Context, record requestRecord) (context.Context, *requestSpan) {
	now := time.Now()
	record.ID = uuid.NewString()
	record.RequestID, record.TraceID = record.ID, record.ID
	if parent := contextSpan(ctx); parent != nil && record.Kind != "incoming" {
		parent.mu.Lock()
		p := parent.record
		parent.mu.Unlock()
		record.RequestID, record.TraceID, record.ParentID = p.RequestID, p.TraceID, p.ID
		record.BotID = firstText(record.BotID, p.BotID)
		record.WorkerID = firstText(record.WorkerID, p.WorkerID)
		record.Platform = firstText(record.Platform, p.Platform)
		record.Scene = firstText(record.Scene, p.Scene)
	}
	record.StartedAt, record.Outcome = now.UnixMilli(), "running"
	span := &requestSpan{record: record, started: now, monitor: g.monitor}
	span.monitor.enqueue(record)
	return context.WithValue(ctx, requestSpanKey{}, span), span
}

func (s *requestSpan) update(update func(*requestRecord)) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	update(&s.record)
	s.monitor.enqueue(s.record)
}

func tagRequest(ctx context.Context, botID, workerID, platform, scene string) {
	contextSpan(ctx).update(func(r *requestRecord) {
		r.BotID = firstText(botID, r.BotID)
		r.WorkerID = firstText(workerID, r.WorkerID)
		r.Platform = firstText(platform, r.Platform)
		r.Scene = firstText(scene, r.Scene)
	})
}

func tagTrace(ctx context.Context, id string) {
	if requestIDPattern.MatchString(id) {
		contextSpan(ctx).update(func(r *requestRecord) { r.TraceID = id })
	}
}

func tagCode(ctx context.Context, code, outcome string) {
	contextSpan(ctx).update(func(r *requestRecord) {
		r.Code = code
		if outcome != "" {
			r.Outcome = outcome
		}
	})
}

// AddTiming adds to a named stage duration on the current span (accumulating repeated calls).
func addTiming(ctx context.Context, name string, elapsed time.Duration) {
	if elapsed <= 0 {
		return
	}
	contextSpan(ctx).update(func(r *requestRecord) {
		if r.Timings == nil {
			r.Timings = make(map[string]float64)
		}
		r.Timings[name] = math.Round((r.Timings[name]+float64(elapsed.Microseconds())/1000)*10) / 10
	})
}

func timeStage(ctx context.Context, name string) func() {
	started := time.Now()
	return func() { addTiming(ctx, name, time.Since(started)) }
}

func intPtrOrNil(v int) *int {
	if v <= 0 {
		return nil
	}
	return &v
}

func tagMediaInfo(ctx context.Context, size int64, mediaType string) {
	contextSpan(ctx).update(func(r *requestRecord) {
		if r.MediaBytes == 0 {
			r.MediaBytes = size
		}
		if r.MediaType == "" {
			r.MediaType = mediaType
		}
	})
}

func (s *requestSpan) finish(status int) {
	s.finishWithStatus(status, status >= 400)
}

func (s *requestSpan) finishPlatform(result apiResponse) {
	s.delivery(result.body)
	s.update(func(r *requestRecord) {
		if r.HTTPStatus == nil {
			status := result.upstreamStatus
			if status == 0 {
				status = result.status
			}
			if status > 0 {
				r.HTTPStatus = &status
			}
		}
	})
	s.finishWithStatus(0, result.status >= 400)
}

func (s *requestSpan) finishWithStatus(status int, failed bool) {
	s.update(func(r *requestRecord) {
		if r.DurationMS != nil {
			return
		}
		if status > 0 {
			r.HTTPStatus = &status
		}
		if r.Outcome == "running" {
			if failed {
				r.Outcome = "error"
			} else {
				r.Outcome = "ok"
			}
		}
		if r.Outcome == "error" && r.Code == "" {
			r.Code = "HTTP_ERROR"
		}
		duration := float64(time.Since(s.started).Microseconds()) / 1000
		r.DurationMS = &duration
		if s.monitor.metrics != nil {
			s.monitor.metrics.record(*r)
		}
		if r.Kind == "worker" && r.Operation == "POST event" && r.alertInstance != "" {
			s.monitor.alerts.observeKey(alertKey{kind: "worker_delivery", target: r.WorkerID, instance: r.alertInstance}, r.Code, failed || r.Outcome == "error", 3)
		}
		if r.Kind == "platform" && r.BotID != "" && r.alertInstance != "" && (status == 401 || !failed && r.Outcome == "ok") {
			s.monitor.alerts.observeKey(alertKey{kind: "platform_auth", target: r.BotID, instance: r.alertInstance}, "PLATFORM_UNAUTHORIZED", status == 401, 1)
		}
	})
}

func (s *requestSpan) delivery(body any) {
	data, _ := body.(map[string]any)
	if data == nil {
		return
	}
	s.update(func(r *requestRecord) {
		if code, ok := data["code"].(string); ok {
			r.Code = code
		}
		r.DeliveryState, _ = data["deliveryState"].(string)
		if retry, ok := data["retryable"].(bool); ok {
			r.Retryable = &retry
		}
		r.PlatformCode, _ = data["platformCode"].(int64)
		r.RetryAfter, _ = data["retryAfter"].(int64)
		if trace, ok := data["traceId"].(string); ok && len(trace) <= 128 {
			r.PlatformTraceID = trace
		}
		if data["partial"] == true {
			r.Outcome = "partial"
		}
		if data["fallbackUsed"] == true {
			r.Outcome = "fallback"
		}
	})
}

type observedResponse struct {
	http.ResponseWriter
	span   *requestSpan
	status int
}

func (w *observedResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *observedResponse) WriteHeader(status int) {
	if status >= 200 && w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *observedResponse) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.ResponseWriter.Write(p)
}

func (g *gateway) monitorHTTP(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		segment := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)[0]
		if !oneOf(segment, "v1", "webhooks", "media") {
			mux.ServeHTTP(w, r)
			return
		}
		_, pattern := mux.Handler(r)
		path := strings.TrimPrefix(pattern, r.Method+" ")
		if path == "" || path == pattern {
			path = "(unmatched)"
			if r.Method == http.MethodHead && strings.HasPrefix(pattern, "GET ") {
				path = strings.TrimPrefix(pattern, "GET ")
			}
		}
		ctx, span := g.beginSpan(r.Context(), requestRecord{Kind: "incoming", Operation: r.Method + " " + path})
		w.Header().Set("X-Request-Id", span.record.RequestID)
		recorded := &observedResponse{ResponseWriter: w, span: span}
		defer func() { span.finish(recorded.status) }()
		mux.ServeHTTP(recorded, r.WithContext(ctx))
	})
}

func (g *gateway) adminRequests(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	filter := r.URL.Query()
	if id := strings.ToLower(filter.Get("requestId")); id != "" && !requestIDPattern.MatchString(id) {
		writeJSON(w, 400, map[string]string{"error": "Invalid request ID"})
		return
	}
	g.monitor.flush(r.Context())
	page, err := readRequestHistory(r.Context(), g.repo.db, filter)
	if err != nil {
		writeJSON(w, 503, map[string]string{"error": "Request history is temporarily unavailable"})
		return
	}
	g.monitor.mu.Lock()
	page.Pending, page.Dropped = len(g.monitor.pending), g.monitor.dropped
	g.monitor.mu.Unlock()
	writeJSON(w, 200, page)
}

func recordCached(ctx context.Context, body json.RawMessage) {
	var value map[string]any
	if json.Unmarshal(body, &value) == nil {
		contextSpan(ctx).delivery(value)
	}
	tagCode(ctx, "IDEMPOTENCY_HIT", "")
}

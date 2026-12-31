package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"math"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type spanEvent struct {
	Name       string         `json:"name"`
	OffsetMS   float64        `json:"offsetMs"`
	Attributes map[string]any `json:"attributes,omitempty"`
}

type spanLink struct {
	TraceID string `json:"traceId"`
	SpanID  string `json:"spanId,omitempty"`
}

type requestRecord struct {
	alertInstance     string
	ID                string             `json:"id"`
	RequestID         string             `json:"requestId"`
	TraceID           string             `json:"traceId"`
	ParentID          string             `json:"parentId,omitempty"`
	RemoteParentID    string             `json:"remoteParentId,omitempty"`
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
	Attributes        map[string]any     `json:"attributes,omitempty"`
	Events            []spanEvent        `json:"events,omitempty"`
	Links             []spanLink         `json:"links,omitempty"`
}

const (
	maxPendingRequests     = 2000
	maxSpanAttributesBytes = 16 << 10
	maxSpanEvents          = 64
)

type traceParentContext struct {
	traceID string
	spanID  string
}

type traceContextKey struct{}

func newTraceID() string { return strings.ReplaceAll(uuid.NewString(), "-", "") }

var traceParentPattern = regexp.MustCompile(`^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$`)

func parseTraceParent(header string) (traceParentContext, bool) {
	parts := traceParentPattern.FindStringSubmatch(strings.ToLower(strings.TrimSpace(header)))
	if parts == nil || parts[1] == "00000000000000000000000000000000" || parts[2] == "0000000000000000" {
		return traceParentContext{}, false
	}
	return traceParentContext{traceID: parts[1], spanID: parts[2]}, true
}

func formatTraceParent(traceID, spanID string) string {
	cleanT := strings.ToLower(strings.ReplaceAll(traceID, "-", ""))
	cleanS := strings.ToLower(strings.ReplaceAll(spanID, "-", ""))
	if len(cleanS) > 16 {
		cleanS = cleanS[:16]
	}
	if traceParentPattern.MatchString("00-" + cleanT + "-" + cleanS + "-01") {
		return "00-" + cleanT + "-" + cleanS + "-01"
	}
	return ""
}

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
	sampleRate    float64 // head sampling rate in [0,1]; <=0 default handled by sampleTrace
	sampleSet     bool
}

func (m *requestMonitor) sampleTrace() bool {
	rate := 1.0
	if m != nil && m.sampleSet {
		rate = m.sampleRate
	}
	if rate <= 0 {
		return false
	}
	if rate >= 1 {
		return true
	}
	return rand.Float64() < rate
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
	record.Timings = cloneStringFloatMap(record.Timings)
	record.Attributes = sanitizeSpanAttributes(record.Attributes)
	if record.Events != nil {
		events := make([]spanEvent, len(record.Events))
		copy(events, record.Events)
		record.Events = events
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

type timingSpanKey struct{}

func timingSpan(ctx context.Context) *requestSpan {
	if ts, ok := ctx.Value(timingSpanKey{}).(*requestSpan); ok && ts != nil && !ts.sampledOut {
		return ts
	}
	return contextSpan(ctx)
}

type requestSpan struct {
	mu         sync.Mutex
	record     requestRecord
	started    time.Time
	monitor    *requestMonitor
	sampledOut bool
	children   int
}

func contextSpan(ctx context.Context) *requestSpan {
	span, _ := ctx.Value(requestSpanKey{}).(*requestSpan)
	return span
}

func cloneStringFloatMap(in map[string]float64) map[string]float64 {
	if in == nil {
		return nil
	}
	out := make(map[string]float64, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func sanitizeSpanAttributes(in map[string]any) map[string]any {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		switch v.(type) {
		case string, bool, int, int64, float64:
			out[k] = v
		}
	}
	raw, err := json.Marshal(out)
	for err != nil || len(raw) > maxSpanAttributesBytes {
		removed := false
		for k := range out {
			if k != "gateway.warning.type" {
				delete(out, k)
				removed = true
				break
			}
		}
		if !removed {
			break
		}
		out["gateway.warning.type"] = "span_attributes_limit_exceeded"
		raw, err = json.Marshal(out)
	}
	return out
}

func (s *requestSpan) setAttributes(attrs map[string]any) {
	if s == nil || s.sampledOut || len(attrs) == 0 {
		return
	}
	s.update(func(r *requestRecord) {
		if r.Attributes == nil {
			r.Attributes = make(map[string]any, len(attrs))
		}
		for k, v := range attrs {
			if k == "" || len(r.Attributes) >= 128 {
				continue
			}
			switch val := v.(type) {
			case string:
				if len(val) > 1024 {
					val = val[:1024]
				}
				r.Attributes[k] = val
			case bool, int, int64, float64:
				r.Attributes[k] = val
			}
		}
	})
}

func (s *requestSpan) addEvent(name string, attrs map[string]any) {
	if s == nil || s.sampledOut || name == "" {
		return
	}
	s.mu.Lock()
	offset := float64(time.Since(s.started).Microseconds()) / 1000
	s.mu.Unlock()
	s.update(func(r *requestRecord) {
		if len(r.Events) >= maxSpanEvents {
			return
		}
		clean := sanitizeSpanAttributes(attrs)
		r.Events = append(r.Events, spanEvent{Name: name, OffsetMS: math.Round(offset*10) / 10, Attributes: clean})
	})
}

func (s *requestSpan) addLink(traceID, spanID string) {
	if s == nil || s.sampledOut || traceID == "" {
		return
	}
	s.update(func(r *requestRecord) {
		r.Links = appendUniqueLink(r.Links, spanLink{TraceID: traceID, SpanID: spanID})
	})
}

// linkParent binds a root/incoming span to a cross-process parent (from replyToken or traceparent),
// updating TraceID and ParentID atomically so subsequent child spans inherit the joined trace.
func (s *requestSpan) linkParent(traceID, spanID string) {
	if s == nil || s.sampledOut || traceID == "" || len(traceID) > 64 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	hasChildren := s.children > 0
	s.updateLocked(func(r *requestRecord) {
		// Never mutate TraceID once children exist (children already copied the old TraceID).
		if !hasChildren && r.Kind == "incoming" {
			r.TraceID = traceID
		}
		// ParentID is only set within the same trace to keep tree queries consistent.
		if !hasChildren && requestIDPattern.MatchString(spanID) && spanID != r.ID && r.TraceID == traceID {
			r.ParentID = spanID
			r.RemoteParentID = spanID
		} else if spanID != "" {
			s.record.Links = appendUniqueLink(s.record.Links, spanLink{TraceID: traceID, SpanID: spanID})
		}
	})
}

func appendUniqueLink(links []spanLink, link spanLink) []spanLink {
	for _, l := range links {
		if l.TraceID == link.TraceID && l.SpanID == link.SpanID {
			return links
		}
	}
	if len(links) >= 16 {
		return links
	}
	return append(links, link)
}

func (g *gateway) beginSpan(ctx context.Context, record requestRecord) (context.Context, *requestSpan) {
	return beginTraceSpan(ctx, record, g.monitor)
}

func beginTraceSpan(ctx context.Context, record requestRecord, monitor *requestMonitor) (context.Context, *requestSpan) {
	sampledOut := &requestSpan{monitor: monitor, started: time.Now(), sampledOut: true}
	if record.Kind == "incoming" {
		// Head sampling on entry spans: unsampled traces incur zero span overhead (Cloudflare model).
		if monitor == nil || !monitor.sampleTrace() {
			return context.WithValue(ctx, requestSpanKey{}, sampledOut), sampledOut
		}
	}
	now := time.Now()
	record.ID = uuid.NewString()
	record.TraceID = record.ID
	record.RequestID = record.ID
	if parent := contextSpan(ctx); parent != nil {
		monitor = parent.monitor
		parent.mu.Lock()
		isUntraced := parent.sampledOut
		p := parent.record
		parent.children++
		parent.mu.Unlock()
		if isUntraced {
			u := &requestSpan{monitor: monitor, started: time.Now(), sampledOut: true}
			return context.WithValue(ctx, requestSpanKey{}, u), u
		}
		record.TraceID = p.TraceID
		if record.Kind != "incoming" {
			record.RequestID = p.RequestID
		}
		record.ParentID = p.ID
		record.BotID = firstText(record.BotID, p.BotID)
		record.WorkerID = firstText(record.WorkerID, p.WorkerID)
		record.Platform = firstText(record.Platform, p.Platform)
		record.Scene = firstText(record.Scene, p.Scene)
	} else if record.Kind == "incoming" {
		// W3C traceparent support for external callers (e.g. workers or gateways initiating traces).
		if tp, ok := parseTraceParent(ctxHeader(ctx)); ok {
			record.TraceID = tp.traceID
			record.RemoteParentID = tp.spanID
			record.Links = append(record.Links, spanLink{TraceID: tp.traceID, SpanID: tp.spanID})
		}
	}
	record.StartedAt, record.Outcome = now.UnixMilli(), "running"
	span := &requestSpan{record: record, started: now, monitor: monitor}
	span.monitor.enqueue(record)
	cctx := context.WithValue(ctx, requestSpanKey{}, span)
	return context.WithValue(cctx, timingSpanKey{}, span), span
}

type httpHeaderContextKey struct{}

func withHTTPHeaderContext(ctx context.Context, h http.Header) context.Context {
	return context.WithValue(ctx, httpHeaderContextKey{}, h)
}

func ctxHeader(ctx context.Context) string {
	h, _ := ctx.Value(httpHeaderContextKey{}).(http.Header)
	if h == nil {
		return ""
	}
	return h.Get("traceparent")
}

func mergeAttrMaps(base, extra map[string]any) map[string]any {
	if len(extra) == 0 {
		return base
	}
	out := make(map[string]any, len(base)+len(extra))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func traceParentForSpan(s *requestSpan) string {
	if s == nil || s.sampledOut {
		return ""
	}
	s.mu.Lock()
	traceID, spanID := s.record.TraceID, s.record.ID
	s.mu.Unlock()
	return formatTraceParent(traceID, spanID)
}

// enterSpan runs fn inside a child span of kind "stage" (defaults to parent platform/target tags),
// mirroring Cloudflare's tracing.enterSpan: automatic parent from context, automatic finish on return.
func enterSpan(ctx context.Context, operation string, attrs map[string]any, fn func(context.Context, *requestSpan)) {
	parent := contextSpan(ctx)
	if parent == nil || parent.monitor == nil {
		fn(ctx, nil)
		return
	}
	cctx, s := beginTraceSpan(ctx, requestRecord{Kind: "stage", Operation: operation}, parent.monitor)
	if ts := timingSpan(ctx); ts != nil {
		cctx = context.WithValue(cctx, timingSpanKey{}, ts)
	}
	if len(attrs) > 0 {
		s.setAttributes(attrs)
	}
	defer func() {
		if rec := recover(); rec != nil {
			s.addEvent("exception", map[string]any{"message": "panic in traced operation"})
			s.finishWithStatus(500, true)
			panic(rec)
		}
		s.finish(0)
	}()
	fn(cctx, s)
}

func (s *requestSpan) update(update func(*requestRecord)) {
	if s == nil || s.sampledOut || s.monitor == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updateLocked(update)
}

func (s *requestSpan) updateLocked(update func(*requestRecord)) {
	update(&s.record)
	if s.monitor != nil {
		s.monitor.enqueue(s.record)
	}
}

func tagRequest(ctx context.Context, botID, workerID, platform, scene string) {
	contextSpan(ctx).update(func(r *requestRecord) {
		r.BotID = firstText(botID, r.BotID)
		r.WorkerID = firstText(workerID, r.WorkerID)
		r.Platform = firstText(platform, r.Platform)
		r.Scene = firstText(scene, r.Scene)
	})
}

// linkTrace joins the current span and all subsequently created children into an existing trace
// under parentSpanID, without rewriting already-created sibling/parent spans.
func linkTrace(ctx context.Context, traceID, parentSpanID string) {
	span := contextSpan(ctx)
	if span == nil || span.sampledOut || traceID == "" || (!requestIDPattern.MatchString(traceID) && len(traceID) != 32) {
		return
	}
	span.linkParent(traceID, parentSpanID)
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
	timingSpan(ctx).update(func(r *requestRecord) {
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
	timingSpan(ctx).update(func(r *requestRecord) {
		if r.MediaBytes == 0 && size > 0 {
			r.MediaBytes = size
		}
		if r.MediaType == "" {
			r.MediaType = mediaType
		}
		if r.Attributes == nil {
			r.Attributes = map[string]any{}
		}
		if r.MediaType != "" {
			r.Attributes["media.type"] = r.MediaType
		}
		if r.MediaBytes > 0 {
			r.Attributes["media.bytes"] = r.MediaBytes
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
		if r.Attributes == nil {
			r.Attributes = map[string]any{}
		}
		if _, ok := r.Attributes["http.response.status_code"]; !ok && r.HTTPStatus != nil {
			r.Attributes["http.response.status_code"] = *r.HTTPStatus
		}
		if len(r.Attributes) == 0 {
			r.Attributes = nil
		}
		if r.Kind != "stage" && s.monitor.metrics != nil {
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
		ctx, span := g.beginSpan(withHTTPHeaderContext(r.Context(), r.Header), requestRecord{Kind: "incoming", Operation: r.Method + " " + path,
			Attributes: map[string]any{"http.request.method": r.Method, "url.path": r.URL.Path, "server.address": r.Host}})
		w.Header().Set("X-Request-Id", span.record.RequestID)
		recorded := &observedResponse{ResponseWriter: w, span: span}
		defer func() {
			span.setAttributes(map[string]any{"http.response.status_code": recorded.status})
			span.finish(recorded.status)
		}()
		mux.ServeHTTP(recorded, r.WithContext(ctx))
	})
}

func (g *gateway) adminRequests(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	filter := r.URL.Query()
	if id := strings.ToLower(filter.Get("requestId")); id != "" && !historyTraceParamPattern.MatchString(id) {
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

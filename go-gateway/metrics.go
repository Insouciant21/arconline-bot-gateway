package main

import (
	"crypto/hmac"
	"fmt"
	"net/http"
	"strings"
	"sync"
)

type spanMetricKey struct{ kind, platform, outcome string }

type spanMetric struct {
	count uint64
	ms    float64
}

type gatewayMetrics struct {
	mu    sync.Mutex
	spans map[spanMetricKey]spanMetric
	token string
}

func (m *gatewayMetrics) record(r requestRecord) {
	if m.token == "" || r.DurationMS == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	key := spanMetricKey{r.Kind, r.Platform, r.Outcome}
	value := m.spans[key]
	value.count++
	value.ms += *r.DurationMS
	m.spans[key] = value
}

func (g *gateway) exportMetrics(w http.ResponseWriter, r *http.Request) {
	token := g.metrics.token
	if token == "" {
		http.NotFound(w, r)
		return
	}
	provided := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || !hmac.Equal([]byte(token), []byte(provided)) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	g.metrics.mu.Lock()
	spans := make(map[spanMetricKey]spanMetric, len(g.metrics.spans))
	for key, value := range g.metrics.spans {
		spans[key] = value
	}
	g.metrics.mu.Unlock()
	fmt.Fprintln(w, "# TYPE bot_gateway_span_total counter")
	for key, value := range spans {
		fmt.Fprintf(w, "bot_gateway_span_total{kind=%q,platform=%q,outcome=%q} %d\n", key.kind, key.platform, key.outcome, value.count)
	}
	fmt.Fprintln(w, "# TYPE bot_gateway_span_duration_seconds_total counter")
	for key, value := range spans {
		fmt.Fprintf(w, "bot_gateway_span_duration_seconds_total{kind=%q,platform=%q,outcome=%q} %g\n", key.kind, key.platform, key.outcome, value.ms/1000)
	}
	g.monitor.mu.Lock()
	pending, dropped, failures := len(g.monitor.pending), g.monitor.dropped, g.monitor.writeFailures
	g.monitor.mu.Unlock()
	fmt.Fprintf(w, "# TYPE bot_gateway_history_pending gauge\nbot_gateway_history_pending %d\n", pending)
	fmt.Fprintf(w, "# TYPE bot_gateway_history_dropped_total counter\nbot_gateway_history_dropped_total %d\n", dropped)
	fmt.Fprintf(w, "# TYPE bot_gateway_history_write_failures_total counter\nbot_gateway_history_write_failures_total %d\n", failures)
	connections := map[string]int{"connecting": 0, "connected": 0, "reconnecting": 0, "stopped": 0}
	workers := map[string]int{"healthy": 0, "degraded": 0, "unreachable": 0}
	g.health.mu.RLock()
	for _, entry := range g.health.sockets {
		connections[entry.State]++
	}
	for _, entry := range g.health.workers {
		workers[entry.status.State]++
	}
	g.health.mu.RUnlock()
	fmt.Fprintln(w, "# TYPE bot_gateway_qq_websockets gauge")
	for state, total := range connections {
		fmt.Fprintf(w, "bot_gateway_qq_websockets{state=%q} %d\n", state, total)
	}
	fmt.Fprintln(w, "# TYPE bot_gateway_workers gauge")
	for state, total := range workers {
		fmt.Fprintf(w, "bot_gateway_workers{state=%q} %d\n", state, total)
	}
}

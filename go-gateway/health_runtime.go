package main

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"
)

type runtimeStatus struct {
	State     string `json:"state"`
	Code      string `json:"code,omitempty"`
	CheckedAt string `json:"checkedAt"`
	LatencyMS *int64 `json:"latencyMs,omitempty"`
}

type workerHealth struct {
	signing, endpoint string
	failures          int
	status            runtimeStatus
}

type runtimeHealth struct {
	mu      sync.RWMutex
	sockets map[string]runtimeStatus
	workers map[string]workerHealth
}

func (g *gateway) socketStatus(botID, state, code string) {
	g.health.mu.Lock()
	previous, exists := g.health.sockets[botID]
	if state == "" {
		delete(g.health.sockets, botID)
	} else {
		g.health.sockets[botID] = runtimeStatus{State: state, Code: code, CheckedAt: time.Now().UTC().Format(apiTimeLayout)}
	}
	g.health.mu.Unlock()
	if previous.State != state || previous.Code != code {
		g.admin.hub.changed("runtime")
	}
	if state == "stopped" || state == "reconnecting" && previous.State == "connected" {
		g.alerts.observe("qq_websocket", botID, code, true, 1)
	} else if state == "reconnecting" {
		g.alerts.observe("qq_websocket", botID, code, true, 3)
	} else if state == "connected" || state == "" && exists {
		g.alerts.observe("qq_websocket", botID, code, false, 1)
	}
}

func (g *gateway) pingWorker(ctx context.Context, worker workerRecord) (wireObject, int, int64, error) {
	return g.postWorker(ctx, worker, "ping", "", map[string]any{"version": 1, "type": "ping",
		"workerId": worker.id, "timestamp": time.Now().UTC().Format(apiTimeLayout)}, nil)
}

func (g *gateway) recordWorkerCheck(ctx context.Context, worker workerRecord, latency int64, problem error) {
	current, err := g.repo.workerByID(ctx, worker.id)
	if err != nil || !current.enabled || current.signing != worker.signing || optionalString(current.endpoint) != optionalString(worker.endpoint) {
		return
	}
	code := ""
	if problem != nil {
		code = "WORKER_FAILED"
		var failure *workerHTTPError
		if errors.As(problem, &failure) {
			code = failure.code
		}
	}
	g.health.mu.Lock()
	entry := g.health.workers[worker.id]
	endpoint := optionalString(worker.endpoint)
	if entry.signing != worker.signing || entry.endpoint != endpoint {
		entry = workerHealth{signing: worker.signing, endpoint: endpoint}
	}
	state := "healthy"
	if problem != nil {
		state = "degraded"
		entry.failures++
		if entry.failures >= 3 {
			state = "unreachable"
		}
	} else {
		entry.failures = 0
	}
	changed := entry.status.State != state || entry.status.Code != code
	entry.status = runtimeStatus{State: state, Code: code, LatencyMS: &latency, CheckedAt: time.Now().UTC().Format(apiTimeLayout)}
	g.health.workers[worker.id] = entry
	g.health.mu.Unlock()
	if changed {
		g.admin.hub.changed("runtime")
	}
	if state == "unreachable" || state == "healthy" {
		g.alerts.observe("worker_health", worker.id, code, state == "unreachable", 1)
	}
}

func (g *gateway) runWorkerHealth(ctx context.Context) {
	if os.Getenv("WORKER_HEALTH_INTERVAL_MS") == "0" {
		return
	}
	interval := max(30*time.Second, durationEnv("WORKER_HEALTH_INTERVAL_MS", 5*time.Minute))
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		workers, err := queryWorkers(ctx, g.repo.db)
		if err == nil {
			active := make(map[string]bool, len(workers))
			semaphore := make(chan struct{}, 2)
			var checks sync.WaitGroup
			for _, worker := range workers {
				if ctx.Err() != nil {
					break
				}
				if !worker.enabled || optionalString(worker.endpoint) == "" {
					continue
				}
				active[worker.id] = true
				semaphore <- struct{}{}
				checks.Go(func() {
					defer func() { <-semaphore }()
					probe, cancel := context.WithTimeout(ctx, 5*time.Second)
					defer cancel()
					_, _, latency, problem := g.pingWorker(probe, worker)
					g.recordWorkerCheck(ctx, worker, latency, problem)
				})
			}
			checks.Wait()
			g.health.mu.Lock()
			for id := range g.health.workers {
				if !active[id] {
					delete(g.health.workers, id)
					g.alerts.observe("worker_health", id, "", false, 1)
				}
			}
			g.health.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (g *gateway) adminBotView(bot botRecord) map[string]any {
	view := g.repo.publicBot(bot)
	g.health.mu.RLock()
	status, ok := g.health.sockets[bot.id]
	g.health.mu.RUnlock()
	if ok && bot.enabled && view["meta"].(map[string]any)["useWebSocket"] == true {
		view["runtime"] = status
	}
	return view
}

func (g *gateway) adminWorkerView(worker workerRecord) map[string]any {
	view := publicWorker(worker)
	g.health.mu.RLock()
	entry, ok := g.health.workers[worker.id]
	g.health.mu.RUnlock()
	if ok && worker.enabled && entry.signing == worker.signing && entry.endpoint == optionalString(worker.endpoint) {
		view["health"] = entry.status
	}
	return view
}

package main

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"
)

const workerHealthFailureThreshold = 3

type runtimeStatus struct {
	State     string `json:"state"`
	Code      string `json:"code,omitempty"`
	CheckedAt string `json:"checkedAt"`
	LatencyMS *int64 `json:"latencyMs,omitempty"`
}

type workerHealth struct {
	workerProbe
	failures int
	status   runtimeStatus
	outageAt time.Time
	name     string
}

type workerProbe struct{ createdAt, signing, endpoint string }

func probeIdentity(worker workerRecord) workerProbe {
	return workerProbe{worker.createdAt, worker.signing, optionalString(worker.endpoint)}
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
	g.health.mu.Lock()
	defer g.health.mu.Unlock()
	current, err := g.repo.workerByID(ctx, worker.id)
	identity := probeIdentity(worker)
	if err != nil || !current.enabled || probeIdentity(current) != identity {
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
	entry := g.health.workers[worker.id]
	if entry.workerProbe != identity {
		entry = workerHealth{workerProbe: identity}
	}
	state := "healthy"
	if problem != nil {
		state = "degraded"
		entry.failures++
		if entry.failures == workerHealthFailureThreshold {
			entry.outageAt = time.Now()
		}
		if entry.failures >= workerHealthFailureThreshold {
			state = "unreachable"
		}
	} else {
		entry.failures = 0
	}
	changed := entry.status.State != state || entry.status.Code != code
	entry.name = current.name
	entry.status = runtimeStatus{State: state, Code: code, LatencyMS: &latency, CheckedAt: time.Now().UTC().Format(apiTimeLayout)}
	g.health.workers[worker.id] = entry
	if changed {
		g.admin.hub.changed("runtime")
	}
	if state == "unreachable" || state == "healthy" {
		g.alerts.observeKey(alertKey{kind: "worker_health", target: worker.id, instance: worker.createdAt}, code, state == "unreachable", 1)
	}
}

// Called under health.mu after a successful configuration write.
func (g *gateway) invalidateWorkerCheck(id string, current workerRecord) {
	entry, exists := g.health.workers[id]
	if exists && (!current.enabled || entry.workerProbe != probeIdentity(current)) {
		delete(g.health.workers, id)
		g.alerts.observeKey(alertKey{kind: "worker_health", target: id, instance: entry.createdAt}, "", false, 1)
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
			semaphore := make(chan struct{}, 2)
			var checks sync.WaitGroup
			for _, worker := range workers {
				if ctx.Err() != nil {
					break
				}
				if !worker.enabled || optionalString(worker.endpoint) == "" {
					continue
				}
				semaphore <- struct{}{}
				checks.Go(func() {
					defer func() { <-semaphore }()
					probe, cancel := context.WithTimeout(ctx, 5*time.Second)
					defer cancel()
					current, err := g.repo.workerByID(probe, worker.id)
					if err != nil || !current.enabled || probeIdentity(current) != probeIdentity(worker) {
						return
					}
					_, _, latency, problem := g.pingWorker(probe, current)
					g.recordWorkerCheck(ctx, current, latency, problem)
				})
			}
			checks.Wait()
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
	if ok && worker.enabled && entry.workerProbe == probeIdentity(worker) {
		view["health"] = entry.status
	}
	return view
}

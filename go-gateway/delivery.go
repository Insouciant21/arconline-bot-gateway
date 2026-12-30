package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

type apiResponse struct {
	status         int
	upstreamStatus int
	body           any
	unknown        bool
	retryable      bool
	consumed       int
	noticeWait     <-chan struct{}
}

func errorResult(status int, code, message string) apiResponse {
	return apiResponse{status: status, body: map[string]any{"code": code, "error": message}}
}

func successResult(body any) apiResponse {
	return apiResponse{status: http.StatusOK, body: body}
}

func (response apiResponse) write(w http.ResponseWriter) {
	writeJSON(w, response.status, response.body)
}

type idempotencyRecord struct {
	RequestHash string          `json:"requestHash"`
	Response    json.RawMessage `json:"response"`
	Status      int             `json:"status,omitempty"`
}

// Stop admitting new keys during sustained write failures without evicting earlier results.
const maxPendingDeliveryResults = 32

type activeDeliveryKey struct{ worker, workerCreatedAt, key string }

type activeDelivery struct {
	hash         string
	done         chan struct{}
	response     apiResponse
	pendingSince time.Time
}

type deliveryKeys struct {
	mu      sync.Mutex
	active  map[activeDeliveryKey]*activeDelivery
	pending int
}

func (g *gateway) idempotent(r *http.Request, worker workerIdentity, fingerprint wireObject, send func() apiResponse) apiResponse {
	key := strings.TrimSpace(strings.Join(r.Header.Values("Idempotency-Key"), ", "))
	if key == "" {
		return send()
	}
	if !idempotencyKeyPattern.MatchString(key) {
		return errorResult(http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Invalid Idempotency-Key header")
	}
	encoded, err := fingerprint.MarshalJSON()
	if err != nil {
		return errorResult(http.StatusBadRequest, "INVALID_PAYLOAD", "Could not encode delivery fingerprint")
	}
	digest := sha256.Sum256(encoded)
	hash := hex.EncodeToString(digest[:])
	activeKey := activeDeliveryKey{worker: worker.id, workerCreatedAt: worker.createdAt, key: key}
	ctx := r.Context()

	g.keys.mu.Lock()
	if active := g.keys.active[activeKey]; active != nil {
		g.keys.mu.Unlock()
		if active.hash != hash {
			return errorResult(http.StatusConflict, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was already used with a different operation or payload")
		}
		waitStart := time.Now()
		select {
		case <-active.done:
			addTiming(ctx, "idempotent_wait", time.Since(waitStart))
			tagCode(ctx, "IDEMPOTENCY_HIT", "")
			return active.response
		case <-ctx.Done():
			return errorResult(http.StatusServiceUnavailable, "REQUEST_CANCELED", "Request canceled while waiting for delivery")
		}
	}

	saved, err := g.repo.loadIdempotency(ctx, activeKey)
	if err != nil {
		g.keys.mu.Unlock()
		return errorResult(http.StatusServiceUnavailable, "DATABASE_UNAVAILABLE", "Could not check Idempotency-Key")
	}
	if json.Valid(saved) && string(saved) != "null" {
		g.keys.mu.Unlock()
		var record idempotencyRecord
		if json.Unmarshal(saved, &record) == nil && record.RequestHash != "" && len(record.Response) != 0 {
			if record.RequestHash != hash {
				return errorResult(http.StatusConflict, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was already used with a different operation or payload")
			}
			if record.Status == 0 {
				record.Status = http.StatusOK
			}
			recordCached(ctx, record.Response)
			return apiResponse{status: record.Status, body: record.Response, unknown: record.Status == http.StatusBadGateway}
		}
		// Older TypeScript versions stored the response directly.
		recordCached(ctx, saved)
		return successResult(saved)
	}
	if g.keys.pending >= maxPendingDeliveryResults {
		g.keys.mu.Unlock()
		return errorResult(http.StatusServiceUnavailable, "DATABASE_UNAVAILABLE", "Could not persist recent delivery results")
	}
	active := &activeDelivery{hash: hash, done: make(chan struct{})}
	if g.keys.active == nil {
		g.keys.active = make(map[activeDeliveryKey]*activeDelivery)
	}
	g.keys.active[activeKey] = active
	g.keys.mu.Unlock()
	var pendingSince time.Time
	defer func() {
		g.keys.mu.Lock()
		if pendingSince.IsZero() {
			delete(g.keys.active, activeKey)
		} else {
			active.pendingSince = pendingSince
			g.keys.pending++
		}
		close(active.done)
		g.keys.mu.Unlock()
	}()

	active.response = send()
	if active.response.status == http.StatusOK || active.response.unknown {
		completed := time.Now()
		// A client disconnect must not discard a known delivery result.
		saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		err := g.persistDeliveryResult(saveCtx, activeKey, active, completed)
		cancel()
		if err != nil {
			pendingSince = completed
			log.Print("could not persist outbound idempotency result")
		}
	}
	return active.response
}

func (g *gateway) persistDeliveryResult(ctx context.Context, key activeDeliveryKey, delivery *activeDelivery, completed time.Time) error {
	response, err := json.Marshal(delivery.response.body)
	if err != nil {
		return err
	}
	record := idempotencyRecord{RequestHash: delivery.hash, Response: response}
	if delivery.response.unknown {
		record.Status = delivery.response.status
	}
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return g.repo.saveIdempotency(ctx, key, data, completed)
}

// The maintenance loop retries completed writes. Shutdown retries once it has stopped.
func (g *gateway) flushDeliveryResults(ctx context.Context) error {
	g.keys.mu.Lock()
	if g.keys.pending == 0 {
		g.keys.mu.Unlock()
		return nil
	}
	pending := make(map[activeDeliveryKey]*activeDelivery, g.keys.pending)
	for key, delivery := range g.keys.active {
		if !delivery.pendingSince.IsZero() {
			pending[key] = delivery
		}
	}
	g.keys.mu.Unlock()
	var failures error
	for key, delivery := range pending {
		if time.Since(delivery.pendingSince) <= eventRetention {
			if err := g.persistDeliveryResult(ctx, key, delivery, delivery.pendingSince); err != nil {
				failures = errors.Join(failures, err)
				if ctx.Err() != nil {
					break
				}
				continue
			}
		}
		g.keys.mu.Lock()
		delete(g.keys.active, key)
		g.keys.pending--
		g.keys.mu.Unlock()
	}
	return failures
}

type deliveryTarget struct {
	scene, conversation, replyTo, eventID, streamID string
	thread                                          int64
	seq                                             int
	textParts                                       []string
}

func deliveryFailed(message string) apiResponse {
	return apiResponse{status: http.StatusUnprocessableEntity, body: map[string]any{
		"code": "DELIVERY_FAILED", "error": message, "retryable": false, "deliveryState": "rejected",
	}}
}

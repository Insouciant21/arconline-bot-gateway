package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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

type activeDeliveryKey struct{ worker, key string }

type activeDelivery struct {
	hash     string
	done     chan struct{}
	response apiResponse
}

type deliveryKeys struct {
	mu     sync.Mutex
	active map[activeDeliveryKey]*activeDelivery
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
	activeKey := activeDeliveryKey{worker: worker.id, key: key}
	ctx := r.Context()

	g.keys.mu.Lock()
	if active := g.keys.active[activeKey]; active != nil {
		g.keys.mu.Unlock()
		if active.hash != hash {
			return errorResult(http.StatusConflict, "IDEMPOTENCY_CONFLICT", "Idempotency-Key is currently in flight with a different operation or payload")
		}
		select {
		case <-active.done:
			tagCode(ctx, "IDEMPOTENCY_HIT", "")
			return active.response
		case <-ctx.Done():
			return errorResult(http.StatusServiceUnavailable, "REQUEST_CANCELED", "Request canceled while waiting for delivery")
		}
	}

	saved, err := g.repo.loadIdempotency(ctx, worker.id, key)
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
	active := &activeDelivery{hash: hash, done: make(chan struct{})}
	if g.keys.active == nil {
		g.keys.active = make(map[activeDeliveryKey]*activeDelivery)
	}
	g.keys.active[activeKey] = active
	g.keys.mu.Unlock()
	defer func() {
		g.keys.mu.Lock()
		delete(g.keys.active, activeKey)
		close(active.done)
		g.keys.mu.Unlock()
	}()

	active.response = send()
	if active.response.status == http.StatusOK || active.response.unknown {
		response, err := json.Marshal(active.response.body)
		if err == nil {
			record := idempotencyRecord{RequestHash: hash, Response: response}
			if active.response.unknown {
				record.Status = active.response.status
			}
			var data []byte
			if data, err = json.Marshal(record); err == nil {
				// A client disconnect must not discard a known delivery result.
				saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
				err = g.repo.saveIdempotency(saveCtx, worker.id, key, data)
				cancel()
			}
		}
		if err != nil {
			log.Print("could not persist outbound idempotency result")
		}
	}
	return active.response
}

type deliveryTarget struct {
	scene, conversation, replyTo, eventID, streamID string
	thread                                          int64
	seq                                             int
}

func deliveryFailed(message string) apiResponse {
	return apiResponse{status: http.StatusUnprocessableEntity, body: map[string]any{
		"code": "DELIVERY_FAILED", "error": message, "retryable": false, "deliveryState": "rejected",
	}}
}

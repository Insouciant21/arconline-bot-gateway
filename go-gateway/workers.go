package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	commandName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	startPrefix = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$`)
)

var supportedEvents = []string{"message.edited", "interaction.created", "conversation.updated", "message.reaction"}

type commandSpec struct {
	Name        string   `json:"name"`
	Aliases     []string `json:"aliases,omitempty"`
	Description string   `json:"description,omitempty"`
	Usage       string   `json:"usage,omitempty"`
	Scenes      []string `json:"scenes,omitempty"`
}

type workerManifest struct {
	Name          string        `json:"name,omitempty"`
	Description   string        `json:"description,omitempty"`
	Namespace     string        `json:"namespace,omitempty"`
	Commands      []commandSpec `json:"commands"`
	Events        []string      `json:"events,omitempty"`
	StartPrefixes []string      `json:"startPrefixes,omitempty"`
}

type workerRecord struct {
	id, name, signing, hash, createdAt, updatedAt string
	description, endpoint                         *string
	previousSigning                               *string
	previousSigningUntil                          int64
	manifest                                      *workerManifest
	enabled                                       bool
}

func optionalString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func commandToken(raw string) string {
	name := strings.TrimLeft(strings.ToLower(jsTrim(raw)), "/")
	if commandName.MatchString(name) {
		return name
	}
	return ""
}

func stringArray(raw []any) []string {
	strings := make([]string, 0, len(raw))
	for _, value := range raw {
		if s, ok := value.(string); ok {
			strings = append(strings, s)
		}
	}
	return strings
}

func normalizeManifest(raw wireObject) *workerManifest {
	if raw == nil {
		return nil
	}
	m := &workerManifest{
		Name:        truncateUTF16(jsTrim(raw.text("name")), 64),
		Description: truncateUTF16(jsTrim(raw.text("description")), 240),
		Namespace:   commandToken(raw.text("namespace")), Commands: []commandSpec{},
	}
	seen := map[string]bool{}
	for _, item := range wireArray(raw.get("commands")) {
		obj := wireRecord(item)
		name := commandToken(obj.text("name"))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		spec := commandSpec{Name: name, Description: truncateUTF16(jsTrim(obj.text("description")), 200),
			Usage: truncateUTF16(jsTrim(obj.text("usage")), 120)}
		for _, alias := range stringArray(wireArray(obj.get("aliases"))) {
			alias = strings.ToLower(jsTrim(alias))
			if !commandName.MatchString(strings.TrimPrefix(alias, "/")) {
				continue
			}
			alias = "/" + strings.TrimPrefix(alias, "/")
			if !oneOf(alias, spec.Aliases...) {
				spec.Aliases = append(spec.Aliases, alias)
			}
		}
		if obj.has("scenes") {
			scenes := wireArray(obj.get("scenes"))
			if len(scenes) == 0 {
				return nil
			}
			for _, scene := range stringArray(scenes) {
				if validScene(scene) && !oneOf(scene, spec.Scenes...) {
					spec.Scenes = append(spec.Scenes, scene)
				}
			}
			if len(spec.Scenes) != len(scenes) {
				return nil
			}
		}
		m.Commands = append(m.Commands, spec)
	}
	events := stringArray(wireArray(raw.get("events")))
	for _, event := range supportedEvents {
		if oneOf(event, events...) {
			m.Events = append(m.Events, event)
		}
	}
	for _, prefix := range stringArray(wireArray(raw.get("startPrefixes"))) {
		if prefix = jsTrim(prefix); startPrefix.MatchString(prefix) && !oneOf(prefix, m.StartPrefixes...) {
			m.StartPrefixes = append(m.StartPrefixes, prefix)
		}
	}
	return m
}

func findCommand(m *workerManifest, name string) *commandSpec {
	if m == nil {
		return nil
	}
	for i := range m.Commands {
		if m.Commands[i].Name == name {
			return &m.Commands[i]
		}
	}
	for i := range m.Commands {
		if oneOf("/"+name, m.Commands[i].Aliases...) {
			return &m.Commands[i]
		}
	}
	return nil
}

func commandInScene(spec *commandSpec, scene string) bool {
	return spec == nil || len(spec.Scenes) == 0 || oneOf(scene, spec.Scenes...)
}

const workerColumns = "id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at, previous_signing_secret_enc, previous_signing_until"

func scanWorker(row rowScanner) (workerRecord, error) {
	var w workerRecord
	var manifest *string
	err := row.Scan(&w.id, &w.name, &w.description, &w.endpoint, &w.signing, &w.hash, &manifest, &w.enabled, &w.createdAt, &w.updatedAt, &w.previousSigning, &w.previousSigningUntil)
	if err == nil && manifest != nil {
		if value, err := decodeWire([]byte(*manifest)); err == nil {
			w.manifest = normalizeManifest(wireRecord(value))
		}
	}
	return w, err
}

func (r *repository) workerByID(ctx context.Context, id string) (workerRecord, error) {
	return scanWorker(r.db.QueryRowContext(ctx, "SELECT "+workerColumns+" FROM workers WHERE id = ?", id))
}

func (r *repository) botGrants(ctx context.Context, botID string) ([]workerGrant, error) {
	rows, err := r.db.QueryContext(ctx, "SELECT "+grantColumns+" FROM grants WHERE bot_id = ? ORDER BY priority, worker_id", botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	grants := []workerGrant{}
	for rows.Next() {
		grant, err := scanGrant(rows)
		if err != nil {
			return nil, err
		}
		grants = append(grants, grant)
	}
	return grants, rows.Err()
}

func (r *repository) routingWorkers(ctx context.Context, botID string) (map[string]workerRecord, error) {
	rows, err := r.db.QueryContext(ctx, "SELECT "+workerColumns+" FROM workers WHERE id IN (SELECT worker_id FROM grants WHERE bot_id = ?) AND enabled = 1 AND endpoint_url IS NOT NULL", botID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	workers := map[string]workerRecord{}
	for rows.Next() {
		worker, err := scanWorker(rows)
		if err != nil {
			return nil, err
		}
		workers[worker.id] = worker
	}
	return workers, rows.Err()
}

func randomHex(size int) string {
	b := make([]byte, size)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func (r *repository) encrypt(plain []byte) string {
	nonce := make([]byte, r.gcm.NonceSize())
	_, _ = rand.Read(nonce)
	ciphertext := r.gcm.Seal(nil, nonce, plain, nil)
	tagOffset := len(ciphertext) - r.gcm.Overhead()
	return base64.RawURLEncoding.EncodeToString(nonce) + "." + base64.RawURLEncoding.EncodeToString(ciphertext[tagOffset:]) + "." + base64.RawURLEncoding.EncodeToString(ciphertext[:tagOffset])
}

func workerURL(raw string, allowPrivate bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Hostname() == "" || !oneOf(u.Scheme, "https", "http") {
		return false
	}
	if allowPrivate {
		return true
	}
	_, ipError := netip.ParseAddr(u.Hostname())
	return u.Scheme == "https" && ipError != nil && publicURL(u)
}

type workerHTTPError struct {
	code, message string
	status        int
}

func (e *workerHTTPError) Error() string { return e.message }

func workerSignature(secret []byte, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, secret)
	_, _ = io.WriteString(mac, timestamp+".")
	_, _ = mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

func (g *gateway) postWorker(ctx context.Context, worker workerRecord, action, deliveryID string, envelope any, validate func(wireObject) bool) (value wireObject, httpStatus int, latencyMS int64, problem error) {
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "worker", Operation: "POST " + action, alertInstance: worker.createdAt, WorkerID: worker.id})
	defer func() {
		if problem != nil {
			code := "WORKER_FAILED"
			var failure *workerHTTPError
			if errors.As(problem, &failure) {
				code = failure.code
			}
			tagCode(ctx, code, "error")
		} else if action == "event" {
			switch value.text("action") {
			case "ignore":
				tagCode(ctx, "WORKER_IGNORED", "skipped")
			case "reply":
				tagCode(ctx, "WORKER_REPLIED", "")
				span.update(func(record *requestRecord) { record.MessageCount = len(wireArray(value.get("messages"))) })
			case "defer":
				tagCode(ctx, "WORKER_DEFERRED", "")
			}
		}
		span.finish(httpStatus)
	}()
	endpoint := optionalString(worker.endpoint)
	if endpoint == "" {
		return nil, 0, 0, &workerHTTPError{code: "WORKER_ENDPOINT_MISSING", message: "Worker has no endpointUrl configured (outbound-only worker)"}
	}
	if !workerURL(endpoint, g.privateWorkers) {
		return nil, 0, 0, &workerHTTPError{code: "WORKER_ENDPOINT_INVALID", message: "Worker endpoint URL is not allowed"}
	}
	secret, err := g.repo.decrypt(worker.signing)
	if err != nil {
		return nil, 0, 0, &workerHTTPError{code: "WORKER_SIGNING_FAILED", message: "Worker signing secret is unavailable"}
	}
	raw, err := json.Marshal(envelope)
	if err != nil {
		return nil, 0, 0, err
	}
	now := time.Now()
	ts := strconv.FormatInt(now.Unix(), 10)
	signature := workerSignature(secret, ts, raw)
	if deliveryID == "" {
		deliveryID = "ping_" + ts
	}
	ctx, cancel := context.WithTimeout(ctx, g.workerTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	if tp := traceParentForSpan(span); tp != "" {
		req.Header.Set("traceparent", tp)
	}
	req.Header.Set("X-Gateway-Action", action)
	req.Header.Set("X-Gateway-Timestamp", ts)
	req.Header.Set("X-Gateway-Delivery-Id", deliveryID)
	req.Header.Set("X-Gateway-Signature", signature)
	if worker.previousSigning != nil && now.UnixMilli() < worker.previousSigningUntil {
		previous, err := g.repo.decrypt(*worker.previousSigning)
		if err != nil {
			return nil, 0, 0, &workerHTTPError{code: "WORKER_SIGNING_FAILED", message: "Previous Worker signing secret is unavailable"}
		}
		req.Header.Set("X-Gateway-Signature", workerSignature(previous, ts, raw))
		req.Header.Set("X-Gateway-Signature-Next", signature)
	}
	started := time.Now()
	resp, err := g.workerAPI.Do(req)
	latency := time.Since(started).Milliseconds()
	addTiming(ctx, "worker_http", time.Since(started))
	if err != nil {
		code, message := "WORKER_NETWORK_ERROR", "Worker request failed"
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			code, message = "WORKER_TIMEOUT", "Worker request timed out"
		}
		return nil, 0, latency, &workerHTTPError{code: code, message: message}
	}
	defer resp.Body.Close()
	status := resp.StatusCode
	contextSpan(ctx).update(func(r *requestRecord) { r.HTTPStatus = intPtrOrNil(status) })
	var payload wireObject
	if status == http.StatusNoContent && action == "event" {
		payload = wireObject{property("action", "ignore")}
	} else {
		data, err := io.ReadAll(io.LimitReader(resp.Body, (1<<20)+1))
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, status, latency, &workerHTTPError{code: "WORKER_TIMEOUT", message: "Worker response timed out", status: status}
		}
		if err == nil && len(data) <= 1<<20 {
			result, err := decodeWire(data)
			if err == nil {
				payload = wireRecord(result)
			}
		}
	}
	if status < 200 || status >= 300 {
		return nil, status, latency, &workerHTTPError{
			code: "WORKER_HTTP_ERROR", message: firstText(payload.text("error"), fmt.Sprintf("Worker returned HTTP %d", status)), status: status}
	}
	if payload == nil || action == "ping" && payload.get("ok") == false {
		return nil, status, latency, &workerHTTPError{code: "WORKER_PROTOCOL_ERROR", message: "Worker returned an invalid JSON response", status: status}
	}
	if validate != nil && !validate(payload) {
		return nil, status, latency, &workerHTTPError{code: "WORKER_PROTOCOL_ERROR", message: "Worker returned an invalid protocol response", status: status}
	}
	return payload, status, latency, nil
}

type workerOutcome struct {
	kind, delivery string
	messages       []wireObject
	notice         wireObject
	delay          time.Duration
}

func messageCount(message wireObject) int {
	if message.text("type") == "mediaGroup" {
		return len(wireArray(message.get("media")))
	}
	if message.text("type") == "stream" && message.number("index") > 0 {
		return 0
	}
	return 1
}

func parseWorkerOutcome(payload wireObject, maximum int) (workerOutcome, bool) {
	maximum = max(1, maximum)
	out := workerOutcome{kind: payload.text("action"), delivery: payload.text("delivery")}
	switch out.kind {
	case "ignore":
		return out, true
	case "reply":
		raw := wireArray(payload.get("messages"))
		if len(raw) == 0 || len(raw) > maximum || payload.has("delivery") && out.delivery != "private" {
			return out, false
		}
		total := 0
		for _, value := range raw {
			msg := normalizeMessage(wireRecord(value))
			if msg == nil || msg.text("type") == "stream" {
				return out, false
			}
			total += messageCount(msg)
			if total > maximum {
				return out, false
			}
			out.messages = append(out.messages, msg)
		}
	case "defer":
		if payload.get("pendingNotice") == nil {
			return out, true
		}
		notice := payload.object("pendingNotice")
		out.notice = normalizeMessage(notice.object("message"))
		if out.notice == nil || out.notice.text("type") == "stream" || messageCount(out.notice) > maximum {
			return out, false
		}
		delay := float64(2500)
		switch value := notice.get("delayMs").(type) {
		case json.Number:
			delay, _ = value.Float64()
		case string:
			if n, err := strconv.ParseFloat(jsTrim(value), 64); err == nil {
				delay = n
			}
		case bool:
			delay = 0
			if value {
				delay = 1
			}
		case nil:
			if notice.has("delayMs") {
				delay = 0
			}
		}
		if math.IsNaN(delay) || math.IsInf(delay, 0) {
			delay = 2500
		}
		out.delay = time.Duration(min(30_000, max(250, math.Round(delay)))) * time.Millisecond
	default:
		return out, false
	}
	return out, true
}

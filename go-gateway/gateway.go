package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	apiTimeLayout = "2006-01-02T15:04:05.000Z"
	maxSendJSON   = 128 << 10
)

var (
	mediaIDPattern        = regexp.MustCompile("^[A-Za-z0-9_-]{8,128}$")
	idempotencyKeyPattern = regexp.MustCompile("^[A-Za-z0-9._:-]{1,128}$")
)

type gateway struct {
	repo      *repository
	media     *mediaStore
	qq        *qqClient
	transfers chan struct{}
}

type sendRequest struct {
	Scene    string
	TargetID string
	ThreadID json.RawMessage
	Message  struct {
		Type, MediaType, Text, FileName, FallbackText string
		ExtraBody                                     json.RawMessage
		Media                                         struct{ MediaID, URL, FileID string }
	}
}

func newGateway(repo *repository, media *mediaStore, qq *qqClient) http.Handler {
	g := &gateway{repo: repo, media: media, qq: qq, transfers: make(chan struct{}, 2)}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "timestamp": time.Now().UTC().Format(apiTimeLayout)})
	})
	mux.HandleFunc("POST /v1/media", g.requireWorker(g.upload))
	mux.HandleFunc("POST /v1/bots/{botId}/messages", g.requireWorker(g.send))
	return mux
}

func (g *gateway) requireWorker(next func(http.ResponseWriter, *http.Request, workerIdentity)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		separator := strings.IndexAny(auth, " \t")
		if separator == -1 || !strings.EqualFold(auth[:separator], "Bearer") || strings.TrimSpace(auth[separator:]) == "" {
			fail(w, http.StatusUnauthorized, "UNAUTHORIZED", "Missing worker bearer token")
			return
		}
		worker, err := g.repo.worker(r.Context(), strings.TrimSpace(auth[separator:]))
		switch {
		case errors.Is(err, sql.ErrNoRows):
			fail(w, http.StatusUnauthorized, "UNAUTHORIZED", "Invalid or disabled worker token")
		case err != nil:
			fail(w, http.StatusServiceUnavailable, "DATABASE_UNAVAILABLE", "Could not verify worker token")
		default:
			next(w, r, worker)
		}
	}
}

func (g *gateway) upload(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	if r.Body == http.NoBody {
		fail(w, http.StatusBadRequest, "EMPTY_MEDIA", "Empty media body")
		return
	}
	contentType, valid := mediaContentType(r.Header.Get("Content-Type"))
	if !valid {
		fail(w, http.StatusUnsupportedMediaType, "UNSUPPORTED_MEDIA_TYPE", "Unsupported media type")
		return
	}
	if r.ContentLength > g.media.maxBytes {
		fail(w, http.StatusRequestEntityTooLarge, "MEDIA_TOO_LARGE", errMediaTooLarge.Error())
		return
	}
	media, err := g.media.put(worker.id, contentType, r.Header.Get("X-File-Name"), r.Body)
	switch {
	case errors.Is(err, errMediaTooLarge):
		fail(w, http.StatusRequestEntityTooLarge, "MEDIA_TOO_LARGE", err.Error())
	case err != nil:
		fail(w, http.StatusBadRequest, "MEDIA_INVALID", "Media upload failed")
	default:
		writeJSON(w, http.StatusCreated, map[string]any{
			"mediaId": media.id, "contentType": media.contentType, "size": media.size,
			"expiresAt": media.expiresAt.UTC().Format(apiTimeLayout),
		})
	}
}

func (g *gateway) send(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Minute)
	defer cancel()
	botID := r.PathValue("botId")
	route, err := g.repo.qqRoute(ctx, worker, botID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		fail(w, http.StatusNotFound, "BOT_NOT_FOUND", "QQ bot not found or disabled")
		return
	case err != nil:
		fail(w, http.StatusServiceUnavailable, "DATABASE_UNAVAILABLE", "Could not load bot and grant")
		return
	case route.scenes == nil:
		fail(w, http.StatusForbidden, "FORBIDDEN", "Worker is not authorized for proactive messages on this bot")
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxSendJSON))
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		fail(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Message JSON exceeds 128 KiB")
		return
	}
	if err != nil || !json.Valid(raw) {
		fail(w, http.StatusBadRequest, "INVALID_JSON", "Invalid JSON")
		return
	}
	var body sendRequest
	if json.Unmarshal(raw, &body) != nil {
		fail(w, http.StatusBadRequest, "INVALID_PAYLOAD", "Invalid scene, targetId, or message")
		return
	}
	target := strings.TrimSpace(body.TargetID)
	if (body.Scene != "group" && body.Scene != "c2c") || target == "" || target == "." || target == ".." || body.Message.Type == "" {
		fail(w, http.StatusBadRequest, "INVALID_PAYLOAD", "Invalid scene, targetId, or message")
		return
	}
	if !slices.Contains(route.scenes, body.Scene) {
		fail(w, http.StatusForbidden, "SCENE_FORBIDDEN", "Proactive push to this scene is not permitted")
		return
	}
	if body.ThreadID != nil {
		fail(w, http.StatusBadRequest, "INVALID_PAYLOAD", "threadId must be a positive integer on Telegram bots")
		return
	}
	if key := strings.TrimSpace(strings.Join(r.Header.Values("Idempotency-Key"), ",")); key != "" {
		if !idempotencyKeyPattern.MatchString(key) {
			fail(w, http.StatusBadRequest, "INVALID_IDEMPOTENCY_KEY", "Invalid Idempotency-Key header")
		} else {
			fail(w, http.StatusNotImplemented, "IDEMPOTENCY_UNSUPPORTED", "Idempotency-Key requires the TypeScript gateway")
		}
		return
	}
	message := body.Message
	if message.Type != "media" || message.MediaType != "file" || strings.TrimSpace(message.FallbackText) != "" || message.ExtraBody != nil {
		rejected("This gateway accepts QQ file messages with optional text and fileName", false).write(w)
		return
	}
	mediaID := strings.TrimSpace(message.Media.MediaID)
	var sourceURL *url.URL
	if !mediaIDPattern.MatchString(mediaID) {
		mediaID = ""
		sourceURL, err = url.Parse(strings.TrimSpace(message.Media.URL))
		if err != nil || sourceURL.Scheme != "https" || sourceURL.Hostname() == "" || sourceURL.User != nil || message.Media.FileID != "" {
			fail(w, http.StatusBadRequest, "INVALID_PAYLOAD", "Expected a mediaId or an HTTPS media URL")
			return
		}
	}
	select {
	case g.transfers <- struct{}{}:
		defer func() { <-g.transfers }()
	case <-ctx.Done():
		rejected("QQ transfer did not start before its deadline", true).write(w)
		return
	}
	creds, err := g.repo.credentials(route.encrypted)
	if err != nil {
		rejected("Invalid QQ bot credentials", false).write(w)
		return
	}
	var source fileSource
	if sourceURL != nil {
		var failure *deliveryError
		source, failure = g.qq.download(ctx, sourceURL, g.media.dir)
		if failure != nil {
			failure.write(w)
			return
		}
	} else {
		source, err = g.media.open(worker.id, mediaID)
		if errors.Is(err, errMissingMedia) {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
				"code": "DELIVERY_FAILED", "error": err.Error(), "retryable": false, "deliveryState": "rejected",
			})
			return
		}
		if err != nil {
			rejected("Could not open stored media", true).write(w)
			return
		}
	}
	defer source.close()
	base := "/v2/users/"
	if body.Scene == "group" {
		base = "/v2/groups/"
	}
	base += url.PathEscape(target)
	name := qqFileName(message.FileName, source, sourceURL != nil)
	fileInfo, failure := g.qq.upload(ctx, creds, base, name, source)
	if failure != nil {
		failure.write(w)
		return
	}
	// A transfer can take minutes, so check the credential and authorization again before sending.
	current, err := g.repo.qqRoute(ctx, worker, botID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		rejected("Could not recheck bot and grant before delivery", true).write(w)
		return
	}
	if current.encrypted != route.encrypted || current.updatedAt != route.updatedAt || !slices.Contains(current.scenes, body.Scene) {
		fail(w, http.StatusForbidden, "SCENE_FORBIDDEN", "Bot or grant changed before sending the message")
		return
	}
	result, failure := g.qq.send(ctx, creds, base, fileInfo, message.Text)
	if failure != nil {
		failure.write(w)
		return
	}
	output := map[string]any{"ok": true, "messageId": result.ID}
	if result.ExtInfo.RefIdx != "" {
		output["referenceId"] = result.ExtInfo.RefIdx
	}
	writeJSON(w, http.StatusOK, output)
}

func qqFileName(name string, source fileSource, external bool) string {
	name = strings.TrimSpace(name)
	if name != "" {
		runes := []rune(name)
		name = string(runes[:min(len(runes), 120)])
	} else {
		name = source.name
	}
	name = strings.TrimSpace(name)
	name = name[strings.LastIndexAny(name, "\\/")+1:]
	if name == "." || name == ".." {
		name = ""
	}
	if name != "" && (path.Ext(name) != "" || external) {
		return name
	}
	ext := map[string]string{
		"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp",
		"video/mp4": ".mp4", "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav",
		"application/pdf": ".pdf", "text/plain": ".txt", "application/json": ".json",
		"application/zip": ".zip", "application/x-zip-compressed": ".zip",
	}[source.contentType]
	if ext == "" {
		ext = ".bin"
	}
	if name == "" {
		name = "media"
	}
	return name + ext
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func fail(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{"code": code, "error": message})
}

type deliveryError struct {
	message, traceID   string
	retryable, unknown bool
	platformCode       int64
	retryAfter         int64
}

func rejected(message string, retryable bool) *deliveryError {
	return &deliveryError{message: message, retryable: retryable}
}

func (d *deliveryError) write(w http.ResponseWriter) {
	status, code, state := http.StatusUnprocessableEntity, "DELIVERY_REJECTED", "rejected"
	if d.unknown {
		status, code, state = http.StatusBadGateway, "DELIVERY_UNKNOWN", "unknown"
	} else if d.retryable {
		status, code = http.StatusServiceUnavailable, "DELIVERY_RETRYABLE"
	}
	result := map[string]any{
		"ok": false, "code": code, "error": d.message, "platform": "qq", "retryable": !d.unknown && d.retryable, "deliveryState": state,
	}
	if d.platformCode != 0 {
		result["platformCode"] = d.platformCode
	}
	if d.traceID != "" {
		result["traceId"] = d.traceID
	}
	if d.retryAfter > 0 {
		result["retryAfter"] = d.retryAfter
	}
	writeJSON(w, status, result)
}

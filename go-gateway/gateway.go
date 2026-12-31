package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"regexp"
	"strconv"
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
	admin                  adminState
	monitor                *requestMonitor
	metrics                gatewayMetrics
	health                 runtimeHealth
	alerts                 *gatewayAlerts
	tasks                  backgroundTasks
	stopNotices            chan struct{}
	socketsChanged         chan struct{}
	workerAPI              *http.Client
	privateWorkers         bool
	workerTimeout          time.Duration
	repo                   *repository
	media                  *mediaStore
	qq                     *qqClient
	tg                     *telegramClient
	platforms              map[string]platformAdapter
	imageHost              markdownImageHost
	transfers              chan struct{}
	mediaInFlight          mediaInFlight
	keys                   deliveryKeys
	replies                sessionGates
	publicBase, signingKey string
}

func newGateway(repo *repository, media *mediaStore, qq *qqClient) http.Handler {
	return newGatewayService(repo, media, qq).routes()
}

func newGatewayService(repo *repository, media *mediaStore, qq *qqClient) *gateway {
	g := &gateway{repo: repo, media: media, qq: qq, tg: newTelegramClient(qq.api), transfers: make(chan struct{}, 2),
		stopNotices: make(chan struct{}), socketsChanged: make(chan struct{}, 1),
		publicBase: strings.TrimRight(envOr("PUBLIC_BASE_URL", ""), "/"), signingKey: envOr("MEDIA_SIGNING_KEY", repo.replyKey)}
	g.admin.secret = envOr("ADMIN_SECRET", "")
	g.admin.staticDir = envOr("ADMIN_UI_DIR", "dist/admin-ui")
	g.metrics = gatewayMetrics{token: envOr("GATEWAY_METRICS_TOKEN", ""), spans: make(map[spanMetricKey]spanMetric)}
	g.health = runtimeHealth{sockets: make(map[string]runtimeStatus), workers: make(map[string]workerHealth)}
	sampleRate := 1.0
	if raw := strings.TrimSpace(envOr("TRACE_SAMPLE_RATE", "1")); raw != "" {
		if parsed, err := strconv.ParseFloat(raw, 64); err == nil && parsed >= 0 && parsed <= 1 {
			sampleRate = parsed
		}
	}
	g.monitor = &requestMonitor{db: repo.db, pending: make(map[string]requestRecord), metrics: &g.metrics,
		sampleRate: sampleRate, sampleSet: true}
	g.imageHost, _ = loadMarkdownImageHost()
	g.privateWorkers = strings.EqualFold(envOr("ALLOW_PRIVATE_WORKER_URLS", ""), "true")
	g.workerTimeout = durationEnv("WORKER_TIMEOUT_MS", 15*time.Second)
	g.workerAPI = qq.api
	if g.privateWorkers {
		g.workerAPI = &http.Client{CheckRedirect: qq.api.CheckRedirect}
	}
	g.registerPlatforms()
	return g
}

func (g *gateway) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "timestamp": time.Now().UTC().Format(apiTimeLayout)})
	})
	mux.HandleFunc("GET /metrics", g.exportMetrics)
	mux.HandleFunc("GET /media/{token}", g.serveMedia)
	mux.HandleFunc("POST /webhooks/{platform}/{botId}", g.webhook)
	mux.HandleFunc("GET /v1/bots", g.requireWorker(g.visibleBots))
	mux.HandleFunc("POST /v1/media", g.requireWorker(g.upload))
	mux.HandleFunc("POST /v1/media/inbound", g.requireWorker(g.downloadInbound))
	mux.HandleFunc("POST /v1/replies", g.requireWorker(g.reply))
	mux.HandleFunc("POST /v1/bots/{botId}/messages", g.requireWorker(g.send))
	mux.HandleFunc("POST /v1/bots/{botId}/actions", g.requireWorker(g.action))
	g.registerAdmin(mux)
	return g.monitorHTTP(mux)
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
			tagRequest(r.Context(), "", worker.id, "", "")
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
		contextSpan(r.Context()).update(func(record *requestRecord) {
			record.MediaType, record.MediaBytes = media.contentType, media.size
		})
		writeJSON(w, http.StatusCreated, map[string]any{
			"mediaId": media.id, "contentType": media.contentType, "size": media.size,
			"expiresAt": media.expiresAt.UTC().Format(apiTimeLayout),
		})
	}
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
	if observed, ok := w.(*observedResponse); ok {
		observed.span.delivery(value)
	}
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
	upstreamStatus     int
	retryAfter         int64
	migrateTo          int64
}

func rejected(message string, retryable bool) *deliveryError {
	return &deliveryError{message: message, retryable: retryable}
}

func (d *deliveryError) write(w http.ResponseWriter) {
	d.response("qq").write(w)
}

func (d *deliveryError) response(platform string) apiResponse {
	status, code, state := http.StatusUnprocessableEntity, "DELIVERY_REJECTED", "rejected"
	if d.unknown {
		status, code, state = http.StatusBadGateway, "DELIVERY_UNKNOWN", "unknown"
	} else if d.retryable {
		status, code = http.StatusServiceUnavailable, "DELIVERY_RETRYABLE"
	}
	result := map[string]any{
		"ok": false, "code": code, "error": d.message, "platform": platform, "retryable": !d.unknown && d.retryable, "deliveryState": state,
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
	if d.migrateTo != 0 {
		result["migrateToChatId"] = d.migrateTo
	}
	return apiResponse{status: status, upstreamStatus: d.upstreamStatus, body: result, unknown: d.unknown, retryable: d.retryable && !d.unknown}
}

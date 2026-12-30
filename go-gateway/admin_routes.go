package main

import (
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
)

func (g *gateway) registerAdmin(mux *http.ServeMux) {
	page := g.adminGuard(false, func(w http.ResponseWriter, r *http.Request, _ adminAuth) {
		g.adminAsset(w, r, "index.html", "no-store", true)
	})
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/admin", 302) })
	mux.HandleFunc("GET /admin", page)
	mux.HandleFunc("GET /admin/{$}", page)
	mux.HandleFunc("GET /admin/favicon.svg", g.adminGuard(false, func(w http.ResponseWriter, r *http.Request, _ adminAuth) {
		g.adminAsset(w, r, "favicon.svg", "public, max-age=86400", false)
	}))
	mux.HandleFunc("GET /admin/_astro/{asset...}", g.adminGuard(false, func(w http.ResponseWriter, r *http.Request, _ adminAuth) {
		g.adminAsset(w, r, "_astro/"+r.PathValue("asset"), "public, max-age=31536000, immutable", false)
	}))
	mux.HandleFunc("POST /admin/login", g.adminGuard(false, g.adminLogin))
	mux.HandleFunc("POST /admin/logout", g.adminGuard(false, g.adminLogout))
	mux.HandleFunc("GET /admin/events", g.adminGuard(true, g.adminEvents))
	mux.HandleFunc("GET /admin/session", g.adminGuard(true, func(w http.ResponseWriter, _ *http.Request, _ adminAuth) {
		mode := "password"
		if g.admin.access != nil {
			mode = "access"
		}
		writeJSON(w, 200, map[string]any{"authenticated": true, "publicBaseUrl": nullString(g.publicBase), "authMode": mode, "platforms": []string{"qq", "telegram"}})
	}))
	mux.HandleFunc("DELETE /admin/bots/{id}", g.adminGuard(true, func(w http.ResponseWriter, r *http.Request, _ adminAuth) {
		g.adminDelete(w, r, "bots", "DELETE FROM bots WHERE id = ?", "Bot not found", r.PathValue("id"))
	}))
	mux.HandleFunc("DELETE /admin/workers/{id}", g.adminGuard(true, func(w http.ResponseWriter, r *http.Request, _ adminAuth) {
		g.adminDelete(w, r, "workers", "DELETE FROM workers WHERE id = ?", "Worker not found", r.PathValue("id"))
	}))
	mux.HandleFunc("DELETE /admin/grants/{botId}/{workerId}", g.adminGuard(true, func(w http.ResponseWriter, r *http.Request, _ adminAuth) {
		if r.PathValue("workerId") == workerAlertID {
			g.adminDelete(w, r, "grants", "DELETE FROM worker_alert_grants WHERE bot_id = ?", "Grant not found", r.PathValue("botId"))
			return
		}
		g.adminDelete(w, r, "grants", "DELETE FROM grants WHERE bot_id = ? AND worker_id = ?", "Grant not found", r.PathValue("botId"), r.PathValue("workerId"))
	}))
	for pattern, handler := range map[string]http.HandlerFunc{
		"GET /admin/requests":                   g.adminRequests,
		"GET /admin/bots":                       g.adminListBots,
		"POST /admin/bots":                      g.adminCreateBot,
		"PATCH /admin/bots/{id}":                g.adminEditBot,
		"GET /admin/bots/{id}/routes":           g.adminRoutesPreview,
		"POST /admin/bots/{id}/simulate-route":  g.adminSimulateRoute,
		"POST /admin/bots/{id}/test-send":       g.adminTestSend,
		"POST /admin/bots/{id}/alert-bind-code": g.adminIssueWorkerAlertCode,
		"POST /admin/bots/{id}/sync":            g.adminSyncBot,
		"GET /admin/workers":                    g.adminListWorkers,
		"POST /admin/workers":                   g.adminCreateWorker,
		"PATCH /admin/workers/{id}":             g.adminEditWorker,
		"POST /admin/workers/{id}/rotate-token": g.adminRotateWorker,
		"POST /admin/workers/{id}/ping":         g.adminPingWorker,
		"GET /admin/grants":                     g.adminListGrants,
		"PUT /admin/grants/{botId}/{workerId}":  g.adminPutGrant,
	} {
		mux.HandleFunc(pattern, g.adminGuard(true, func(w http.ResponseWriter, r *http.Request, _ adminAuth) { handler(w, r) }))
	}
}

func acceptsGzip(header string) bool {
	var gzip, identity, wildcard float64
	explicit := false
	for _, part := range strings.Split(strings.ToLower(header), ",") {
		name, value, params := strings.Cut(strings.TrimSpace(part), ";")
		quality := float64(1)
		if params {
			q, err := strconv.ParseFloat(strings.TrimPrefix(strings.TrimSpace(value), "q="), 64)
			if err != nil || q < 0 || q > 1 {
				quality = 0
			} else {
				quality = q
			}
		}
		switch strings.TrimSpace(name) {
		case "gzip":
			gzip, explicit = quality, true
		case "*":
			wildcard = quality
		case "identity":
			identity = quality
		}
	}
	if !explicit {
		gzip = wildcard
	}
	return gzip > 0 && gzip >= identity
}

func (g *gateway) adminAsset(w http.ResponseWriter, r *http.Request, name, cache string, index bool) {
	root, err := os.OpenRoot(g.admin.staticDir)
	missing := func() {
		if index {
			http.Error(w, "Admin UI not built. Run pnpm build first.", http.StatusServiceUnavailable)
		} else {
			http.NotFound(w, r)
		}
	}
	if err != nil {
		missing()
		return
	}
	defer root.Close()
	mime := map[string]string{".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
		".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
		".png": "image/png", ".woff2": "font/woff2", ".json": "application/json; charset=utf-8"}[path.Ext(name)]
	if mime == "" {
		http.NotFound(w, r)
		return
	}
	file, err := root.Open(name)
	if err != nil {
		missing()
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		missing()
		return
	}
	body := file
	if oneOf(path.Ext(name), ".html", ".js", ".mjs", ".css", ".svg", ".json") {
		w.Header().Set("Vary", "Accept-Encoding")
		if acceptsGzip(r.Header.Get("Accept-Encoding")) {
			if encoded, err := root.Open(name + ".gz"); err == nil {
				defer encoded.Close()
				body = encoded
				w.Header().Set("Content-Encoding", "gzip")
			}
		}
	}
	w.Header().Set("Cache-Control", cache)
	w.Header().Set("Content-Type", mime)
	if index {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", adminCSP)
	}
	http.ServeContent(w, r, name, info.ModTime(), body)
}

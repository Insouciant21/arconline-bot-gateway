package main

import (
	"crypto/hmac"
	"fmt"
	"html"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

const adminCookie = "gw_admin_session"
const adminSessionTTL = 12 * time.Hour
const adminCSP = "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self' https://fonts.gstatic.com; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com"

var adminTokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var recordID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type adminAuth struct {
	kind, key string
	expires   time.Time
}

type adminHandler func(http.ResponseWriter, *http.Request, adminAuth)

type loginFailure struct {
	count   int
	expires time.Time
}

type adminState struct {
	secret    string
	access    *accessAuth
	staticDir string
	mu        sync.Mutex
	failures  map[string]loginFailure
	hub       adminHub
}

func requestOrigin(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

func (g *gateway) adminOrigin(r *http.Request) string {
	if u, err := url.Parse(g.publicBase); err == nil && u.Host != "" && oneOf(u.Scheme, "http", "https") {
		return u.Scheme + "://" + u.Host
	}
	return requestOrigin(r)
}

func (g *gateway) validOrigin(r *http.Request) bool {
	site := r.Header.Get("Sec-Fetch-Site")
	if !oneOf(site, "", "same-origin", "none") {
		return false
	}
	origin := r.Header.Get("Origin")
	return oneOf(origin, "", requestOrigin(r), g.adminOrigin(r))
}

func (g *gateway) adminSetCookie(w http.ResponseWriter, r *http.Request, token string, maxAge int) {
	secure := strings.HasPrefix(g.adminOrigin(r), "https://") || r.Header.Get("X-Forwarded-Proto") == "https"
	http.SetCookie(w, &http.Cookie{Name: adminCookie, Value: token, Path: "/admin", MaxAge: maxAge,
		Secure: secure, HttpOnly: true, SameSite: http.SameSiteStrictMode})
}

func adminSessionHash(r *http.Request) string {
	cookie, err := r.Cookie(adminCookie)
	if err != nil || !adminTokenPattern.MatchString(cookie.Value) {
		return ""
	}
	return sha256Hex(cookie.Value)
}

func adminError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func adminOK(w http.ResponseWriter) {
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (g *gateway) accessFailure(w http.ResponseWriter, r *http.Request, code string) {
	mainPage := oneOf(r.URL.Path, "/admin", "/admin/")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if code == "AUTH_REQUIRED" {
		login := g.admin.access.loginURL(r, g.adminOrigin(r))
		if mainPage {
			http.Redirect(w, r, login, 302)
			return
		}
		writeJSON(w, 401, map[string]string{"error": "Unauthorized", "code": code, "loginUrl": login})
		return
	}
	status, title, message := 503, "认证服务暂时不可用", "Access 验证服务暂时不可用，请稍后重试"
	if code == "ACCESS_FORBIDDEN" {
		status, title, message = 403, "当前账号无权访问", "当前 Access 账号不在允许访问的邮箱列表中。"
	}
	if !mainPage {
		writeJSON(w, status, map[string]string{"error": message, "code": code})
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", adminCSP)
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><html lang="zh"><meta charset="utf-8"><title>%s</title><main><h1>%s</h1><p>%s</p>`,
		html.EscapeString(title), html.EscapeString(title), html.EscapeString(message))
	if status == 403 {
		fmt.Fprintf(w, `<a href="%s">退出并切换账号</a>`, html.EscapeString(g.adminOrigin(r)+"/cdn-cgi/access/logout"))
	}
	_, _ = w.Write([]byte("</main></html>"))
}

func (g *gateway) adminGuard(required bool, handler adminHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		auth := adminAuth{}
		if g.admin.access != nil {
			var code string
			auth, code = g.admin.access.check(r)
			if code == "" && g.admin.hub.revokedSession(auth.key) {
				code = "AUTH_REQUIRED"
			}
			if code != "" {
				g.accessFailure(w, r, code)
				return
			}
		} else if required {
			parts := strings.Fields(r.Header.Get("Authorization"))
			if g.admin.secret != "" && len(parts) == 2 && strings.EqualFold(parts[0], "Bearer") && hmac.Equal([]byte(parts[1]), []byte(g.admin.secret)) {
				auth.kind = "bearer"
			} else if hash := adminSessionHash(r); hash != "" {
				var expires int64
				err := g.repo.db.QueryRowContext(r.Context(), "SELECT expires_at FROM admin_sessions WHERE token_hash = ? AND expires_at > ?", hash, time.Now().UnixMilli()).Scan(&expires)
				if err == nil {
					auth = adminAuth{kind: "session", key: "session:" + hash, expires: time.UnixMilli(expires)}
				}
			}
			if auth.kind == "" {
				adminError(w, 401, "Unauthorized")
				return
			}
		}
		if !oneOf(r.Method, http.MethodGet, http.MethodHead) && auth.kind != "bearer" && !g.validOrigin(r) {
			adminError(w, 403, "Invalid origin")
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if required {
			w.Header().Set("Cache-Control", "no-store")
		}
		handler(w, r, auth)
	}
}

func adminClientIP(r *http.Request) string {
	if real := jsTrim(r.Header.Get("X-Real-IP")); net.ParseIP(real) != nil {
		return real
	}
	forwarded := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	if ip := jsTrim(forwarded[len(forwarded)-1]); net.ParseIP(ip) != nil {
		return ip
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return firstText(host, "unknown")
}

func (a *adminState) loginAllowed(ip, secret string) (int, string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	entry := a.failures[ip]
	if entry.expires.After(now) && entry.count >= 10 {
		return 429, "尝试过于频繁，请稍后再试"
	}
	if secret != "" && a.secret != "" && hmac.Equal([]byte(secret), []byte(a.secret)) {
		delete(a.failures, ip)
		return 200, ""
	}
	for key, entry := range a.failures {
		if !entry.expires.After(now) {
			delete(a.failures, key)
		}
	}
	if len(a.failures) >= 1000 {
		for key := range a.failures {
			delete(a.failures, key)
			break
		}
	}
	if a.failures == nil {
		a.failures = make(map[string]loginFailure)
	}
	if !entry.expires.After(now) {
		entry = loginFailure{expires: now.Add(5 * time.Minute)}
	}
	entry.count++
	a.failures[ip] = entry
	return 401, "ADMIN_SECRET 无效"
}

func (g *gateway) adminLogin(w http.ResponseWriter, r *http.Request, _ adminAuth) {
	if g.admin.access != nil {
		writeJSON(w, 404, map[string]string{"error": "Password login is disabled in Cloudflare Access mode", "code": "ACCESS_ONLY"})
		return
	}
	body, problem := readWireBody(w, r)
	if problem.status != 0 || body == nil {
		adminError(w, 400, "Invalid JSON")
		return
	}
	if status, message := g.admin.loginAllowed(adminClientIP(r), jsTrim(body.text("secret"))); status != 200 {
		adminError(w, status, message)
		return
	}
	now := time.Now()
	token := randomHex(32)
	if _, err := g.repo.db.ExecContext(r.Context(), "INSERT INTO admin_sessions(token_hash, created_at, expires_at) VALUES (?, ?, ?)",
		sha256Hex(token), now.UnixMilli(), now.Add(adminSessionTTL).UnixMilli()); err != nil {
		adminError(w, 503, "Admin session is temporarily unavailable")
		return
	}
	g.adminSetCookie(w, r, token, int(adminSessionTTL.Seconds()))
	w.Header().Set("Cache-Control", "no-store")
	adminOK(w)
}

func (g *gateway) adminLogout(w http.ResponseWriter, r *http.Request, auth adminAuth) {
	data := map[string]any{"ok": true}
	if auth.kind == "access" {
		g.admin.hub.revoke(auth.key, auth.expires)
		data["redirectTo"] = g.adminOrigin(r) + "/cdn-cgi/access/logout"
	}
	if hash := adminSessionHash(r); hash != "" {
		if _, err := g.repo.db.ExecContext(r.Context(), "DELETE FROM admin_sessions WHERE token_hash = ?", hash); err != nil {
			adminError(w, 503, "Admin session is temporarily unavailable")
			return
		}
		g.admin.hub.revoke("session:"+hash, time.Now())
	}
	g.adminSetCookie(w, r, "", -1)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, data)
}

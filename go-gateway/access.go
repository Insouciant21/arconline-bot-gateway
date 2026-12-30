package main

import (
	"context"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
)

var emailPattern = regexp.MustCompile(`^[^\s@,]+@[^\s@,]+\.[^\s@,]+$`)

type accessAuth struct {
	issuer            string
	audiences         []string
	emails            []string
	client            *http.Client
	mu                sync.Mutex
	loaded, attempted time.Time
	keys              []jose.JSONWebKey
}

func loadAccessAuth(client *http.Client) (*accessAuth, error) {
	team, aud := envOr("ACCESS_TEAM_DOMAIN", ""), envOr("ACCESS_AUD", "")
	if team == "" && aud == "" {
		return nil, nil
	}
	origin, err := url.Parse(team)
	if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil ||
		!oneOf(origin.Path, "", "/") || origin.RawQuery != "" || origin.ForceQuery || origin.Fragment != "" {
		return nil, errors.New("ACCESS_TEAM_DOMAIN must be an HTTPS origin")
	}
	auth := &accessAuth{issuer: strings.TrimSuffix(origin.String(), "/"), client: client}
	for _, item := range strings.Split(aud, ",") {
		audience := jsTrim(item)
		if strings.IndexFunc(audience, unicode.IsSpace) >= 0 {
			return nil, errors.New("ACCESS_AUD must contain valid audience tags")
		}
		if audience != "" {
			auth.audiences = append(auth.audiences, audience)
		}
	}
	if len(auth.audiences) == 0 {
		return nil, errors.New("ACCESS_AUD is required in Cloudflare Access mode")
	}
	if allow := envOr("ACCESS_ALLOWED_EMAILS", ""); allow != "" {
		for _, value := range strings.Split(allow, ",") {
			email := strings.ToLower(jsTrim(value))
			if !emailPattern.MatchString(email) {
				return nil, errors.New("ACCESS_ALLOWED_EMAILS must contain valid email addresses")
			}
			auth.emails = append(auth.emails, email)
		}
	}
	return auth, nil
}

func (a *accessAuth) key(ctx context.Context, kid string) (*rsa.PublicKey, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	find := func() *rsa.PublicKey {
		var found *rsa.PublicKey
		for _, jwk := range a.keys {
			key, valid := jwk.Key.(*rsa.PublicKey)
			if !valid || !jwk.Valid() || kid != "" && jwk.KeyID != kid || !oneOf(jwk.Use, "", "sig") || !oneOf(jwk.Algorithm, "", "RS256") {
				continue
			}
			if found != nil {
				return nil
			}
			found = key
		}
		return found
	}
	if time.Since(a.loaded) < 10*time.Minute {
		if key := find(); key != nil || time.Since(a.attempted) < 30*time.Second {
			return key, false
		}
	}
	if time.Since(a.attempted) < time.Second {
		return nil, true
	}
	a.attempted = time.Now()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.issuer+"/cdn-cgi/access/certs", nil)
	if err != nil {
		return nil, true
	}
	res, err := a.client.Do(req)
	if err != nil {
		return nil, true
	}
	defer res.Body.Close()
	var keys jose.JSONWebKeySet
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 256<<10)).Decode(&keys) != nil || len(keys.Keys) == 0 {
		return nil, true
	}
	a.loaded, a.keys = time.Now(), keys.Keys
	return find(), false
}

func (a *accessAuth) check(r *http.Request) (adminAuth, string) {
	token := jsTrim(r.Header.Get("Cf-Access-Jwt-Assertion"))
	if _, exists := r.Header["Cf-Access-Jwt-Assertion"]; !exists {
		if cookie, err := r.Cookie("CF_Authorization"); err == nil {
			token = jsTrim(cookie.Value)
		}
	}
	if token == "" || len(token) > 16<<10 {
		return adminAuth{}, "AUTH_REQUIRED"
	}
	parsed, err := jwt.ParseSigned(token, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil || len(parsed.Headers) != 1 {
		return adminAuth{}, "AUTH_REQUIRED"
	}
	key, unavailable := a.key(r.Context(), parsed.Headers[0].KeyID)
	if unavailable {
		return adminAuth{}, "ACCESS_UNAVAILABLE"
	}
	var claims jwt.Claims
	var user struct {
		Email string `json:"email"`
	}
	if key == nil || parsed.Claims(key, &claims, &user) != nil || claims.IssuedAt == nil || claims.Expiry == nil ||
		len(claims.Audience) == 0 || claims.ValidateWithLeeway(jwt.Expected{Issuer: a.issuer, AnyAudience: a.audiences}, 0) != nil {
		return adminAuth{}, "AUTH_REQUIRED"
	}
	if len(a.emails) > 0 && !oneOf(strings.ToLower(jsTrim(user.Email)), a.emails...) {
		return adminAuth{}, "ACCESS_FORBIDDEN"
	}
	return adminAuth{kind: "access", key: "access:" + sha256Hex(token), expires: claims.Expiry.Time()}, ""
}

func (a *accessAuth) loginURL(r *http.Request, origin string) string {
	u, _ := url.Parse(origin)
	host := ""
	if u != nil {
		host = u.Hostname()
	}
	params := url.Values{"kid": {a.audiences[0]}, "redirect_url": {"/admin"}}
	if raw := r.URL.RequestURI(); strings.HasPrefix(raw, "/admin") {
		params.Set("redirect_url", raw)
	}
	return a.issuer + "/cdn-cgi/access/login/" + url.PathEscape(host) + "?" + params.Encode()
}

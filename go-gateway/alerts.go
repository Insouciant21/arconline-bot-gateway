package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"sync"
	"time"
)

type alertKey struct{ kind, target string }

type alertNotice struct {
	Source string `json:"source"`
	Kind   string `json:"kind"`
	Target string `json:"target"`
	State  string `json:"state"`
	Code   string `json:"code,omitempty"`
	Time   string `json:"time"`
}

type alertIncident struct {
	failures int
	active   bool
	sent     bool
	code     string
	next     time.Time
}

type gatewayAlerts struct {
	mu        sync.Mutex
	incidents map[alertKey]*alertIncident
	endpoint  string
	token     string
	client    *http.Client
}

func newGatewayAlerts(client *http.Client) (*gatewayAlerts, error) {
	target := envOr("GATEWAY_ALERT_WEBHOOK_URL", "")
	if target == "" {
		return nil, nil
	}
	u, err := url.Parse(target)
	if err != nil || u.Scheme != "https" || !publicURL(u) || u.Fragment != "" {
		return nil, errors.New("GATEWAY_ALERT_WEBHOOK_URL requires a public HTTPS URL")
	}
	return &gatewayAlerts{incidents: make(map[alertKey]*alertIncident), endpoint: u.String(),
		token: envOr("GATEWAY_ALERT_WEBHOOK_TOKEN", ""), client: client}, nil
}

func (a *gatewayAlerts) observe(kind, target, code string, failed bool, threshold int) {
	if a == nil {
		return
	}
	key := alertKey{kind, target}
	a.mu.Lock()
	defer a.mu.Unlock()
	incident := a.incidents[key]
	if incident == nil {
		if !failed || len(a.incidents) >= 512 {
			return
		}
		incident = &alertIncident{}
		a.incidents[key] = incident
	}
	if failed {
		incident.failures = min(threshold, incident.failures+1)
		incident.active = incident.active || incident.failures >= threshold
		incident.code = code
		return
	}
	incident.failures, incident.active = 0, false
	if !incident.sent && incident.next.IsZero() {
		delete(a.incidents, key)
	}
}

func (a *gatewayAlerts) run(ctx context.Context) {
	if a == nil {
		return
	}
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			a.flush(ctx, now)
		}
	}
}

func (a *gatewayAlerts) flush(ctx context.Context, now time.Time) {
	a.mu.Lock()
	pending := make(map[alertKey]alertNotice)
	for key, incident := range a.incidents {
		if incident.active == incident.sent {
			if !incident.active && incident.failures == 0 {
				delete(a.incidents, key)
			}
			continue
		}
		if now.Before(incident.next) || len(pending) >= 8 {
			continue
		}
		state := "recovered"
		if incident.active {
			state = "firing"
		}
		incident.next = now.Add(time.Minute)
		pending[key] = alertNotice{"bot-gateway", key.kind, key.target, state, incident.code, now.UTC().Format(apiTimeLayout)}
	}
	a.mu.Unlock()
	for key, notice := range pending {
		if ctx.Err() != nil {
			return
		}
		if err := a.send(ctx, notice); err != nil {
			log.Printf("gateway alert delivery failed for %s", notice.Kind)
			continue
		}
		a.mu.Lock()
		incident := a.incidents[key]
		incident.sent = notice.State == "firing"
		incident.next = time.Time{}
		a.mu.Unlock()
	}
}

func (a *gatewayAlerts) send(ctx context.Context, notice alertNotice) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	data, _ := json.Marshal(notice)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.endpoint, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if a.token != "" {
		req.Header.Set("Authorization", "Bearer "+a.token)
	}
	res, err := a.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		return errors.New("alert webhook did not acknowledge delivery")
	}
	return nil
}

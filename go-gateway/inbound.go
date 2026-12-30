package main

import (
	"context"
	"crypto/hmac"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
)

const webhookBodyMax = 2 << 20

type senderIdentity struct {
	ID       string `json:"id"`
	Name     string `json:"name,omitempty"`
	Username string `json:"username,omitempty"`
	Kind     string `json:"kind,omitempty"`
}

type interactionEvent struct {
	ID       string `json:"id"`
	Data     string `json:"data"`
	ButtonID string `json:"buttonId,omitempty"`
}

type inboundEvent struct {
	kind, id, platformEvent, replyEvent, privateUser, messageID, scene, conversation, text string
	sender                                                                                 senderIdentity
	thread                                                                                 int64
	attachments                                                                            []map[string]any
	mentions                                                                               []map[string]any
	reference                                                                              map[string]string
	raw                                                                                    wireObject
	interaction                                                                            *interactionEvent
	noReply                                                                                bool
	maxMessages                                                                            int
	expiresAt                                                                              time.Time
	ttl                                                                                    time.Duration
	ack                                                                                    func(context.Context) *deliveryError
	callbackFeedback                                                                       chan callbackAnswer
}

func firstText(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func optionalText(out map[string]any, to string, source wireObject, from string) {
	if text := source.text(from); text != "" {
		out[to] = text
	}
}

func optionalNumber(out map[string]any, to string, source wireObject, from string) {
	if value, valid := safeInteger(source.get(from)); valid {
		out[to] = value
	}
}

type backgroundTasks struct {
	mu       sync.Mutex
	active   int
	draining bool
	workers  sync.WaitGroup
}

func (b *backgroundTasks) admit() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.draining || b.active >= 128 {
		return false
	}
	b.active++
	b.workers.Add(1)
	return true
}

func (b *backgroundTasks) done() {
	b.mu.Lock()
	b.active--
	b.mu.Unlock()
	b.workers.Done()
}

func (b *backgroundTasks) startDrain() {
	b.mu.Lock()
	b.draining = true
	b.mu.Unlock()
}

type inboundTraceKey struct{}

func inboundTrace(ctx context.Context) string {
	if span := contextSpan(ctx); span != nil {
		span.mu.Lock()
		defer span.mu.Unlock()
		return span.record.TraceID
	}
	id, _ := ctx.Value(inboundTraceKey{}).(string)
	return id
}

func (g *gateway) acceptInbound(ctx context.Context, bot botRecord, event *inboundEvent) (string, bool) {
	if !g.tasks.admit() {
		return "GATEWAY_DRAINING", false
	}
	claimed, err := g.repo.claimEvent(ctx, bot.id, event.id)
	if err != nil || !claimed {
		g.tasks.done()
		if err != nil {
			return "WEBHOOK_DATABASE_FAILURE", false
		}
		return "WEBHOOK_DUPLICATE", true
	}
	ctx = context.WithoutCancel(ctx)
	if inboundTrace(ctx) == "" {
		ctx = context.WithValue(ctx, inboundTraceKey{}, uuid.NewString())
	}
	go func() {
		defer g.tasks.done()
		var acknowledgements sync.WaitGroup
		if event.ack != nil {
			acknowledgements.Go(func() {
				ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "acknowledgeInteraction", BotID: bot.id, Platform: bot.platform, Scene: event.scene})
				if failure := event.ack(ctx); failure != nil {
					span.finishPlatform(failure.response(bot.platform))
				} else {
					span.finish(0)
				}
			})
		}
		g.routeInbound(ctx, bot, *event)
		if event.callbackFeedback != nil {
			close(event.callbackFeedback)
		}
		acknowledgements.Wait()
	}()
	return "WEBHOOK_ACCEPTED", true
}

func (g *gateway) webhook(w http.ResponseWriter, r *http.Request) {
	platform := r.PathValue("platform")
	if !oneOf(platform, "qq", "telegram") {
		tagCode(r.Context(), "WEBHOOK_UNSUPPORTED_PLATFORM", "")
		writeJSON(w, 404, map[string]string{"error": "Unsupported platform"})
		return
	}
	bot, err := g.repo.bot(r.Context(), r.PathValue("botId"))
	if err != nil || !bot.enabled || bot.platform != platform {
		tagCode(r.Context(), "BOT_UNAVAILABLE", "")
		writeJSON(w, 404, map[string]string{"error": "Bot not found"})
		return
	}
	tagRequest(r.Context(), bot.id, "", platform, "")
	var cred telegramCredentials
	if platform == "telegram" {
		secret := r.Header.Get("X-Telegram-Bot-Api-Secret-Token")
		var valid bool
		cred, valid = g.repo.telegramCredentials(bot)
		if !valid || secret == "" || !hmac.Equal([]byte(secret), []byte(cred.WebhookSecret)) {
			tagCode(r.Context(), "WEBHOOK_AUTH_FAILED", "")
			writeJSON(w, 401, map[string]string{"error": "Invalid webhook secret"})
			return
		}
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, webhookBodyMax))
	if err != nil {
		writeJSON(w, 400, map[string]string{"error": "Could not read webhook body"})
		return
	}
	var status int
	var response any
	var event *inboundEvent
	if platform == "qq" {
		status, response, event = g.qqWebhook(r, bot, raw)
	} else {
		frame, err := decodeWire(raw)
		if err != nil {
			writeJSON(w, 400, map[string]string{"error": "Invalid JSON"})
			return
		}
		status, response, event = 200, map[string]bool{"ok": true}, g.telegramInbound(cred, wireRecord(frame))
	}
	if event != nil {
		ctx := r.Context()
		tagRequest(ctx, bot.id, "", platform, event.scene)
		contextSpan(ctx).update(func(record *requestRecord) { record.AttachmentCount = len(event.attachments) })
		code, accepted := g.acceptInbound(ctx, bot, event)
		outcome := ""
		if code == "WEBHOOK_DUPLICATE" {
			outcome = "skipped"
		}
		tagCode(ctx, code, outcome)
		if !accepted {
			w.Header().Set("Retry-After", "10")
			writeJSON(w, 503, map[string]string{"error": "Gateway could not accept this event, please retry shortly"})
			return
		}
	}
	if event == nil {
		switch status {
		case 401:
			tagCode(r.Context(), "WEBHOOK_AUTH_FAILED", "")
		case 400:
			tagCode(r.Context(), "WEBHOOK_INVALID_PAYLOAD", "")
		case 200:
			tagCode(r.Context(), "WEBHOOK_ACK_ONLY", "skipped")
		}
	}
	writeJSON(w, status, response)
}

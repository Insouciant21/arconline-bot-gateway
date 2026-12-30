package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"
)

func (g *gateway) visibleBots(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	grants, err := g.repo.workerGrants(r.Context(), worker.id)
	if err != nil {
		errorResult(503, "DATABASE_UNAVAILABLE", "Could not list authorized bots").write(w)
		return
	}
	bots := make([]map[string]any, 0, len(grants))
	for _, grant := range grants {
		if !grant.enabled {
			continue
		}
		bot, err := g.repo.bot(r.Context(), grant.botID)
		if errors.Is(err, sql.ErrNoRows) || err == nil && !bot.enabled {
			continue
		}
		if err != nil {
			errorResult(503, "DATABASE_UNAVAILABLE", "Could not load authorized bot").write(w)
			return
		}
		proactiveScenes := []string{}
		if grant.allowProactive {
			proactiveScenes = grant.proactiveScenes
		}
		info := map[string]any{
			"id": bot.id, "platform": bot.platform, "label": bot.label, "inboundMode": grant.inboundMode,
			"allowedScenes": grant.allowedScenes, "allowProactive": grant.allowProactive, "proactiveScenes": proactiveScenes,
		}
		if grant.allowManage {
			info["allowManage"] = true
		}
		bots = append(bots, info)
	}
	writeJSON(w, http.StatusOK, map[string]any{"bots": bots})
}

func (g *gateway) send(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Minute)
	defer cancel()
	r = r.WithContext(ctx)
	bot, err := g.repo.bot(ctx, r.PathValue("botId"))
	if errors.Is(err, sql.ErrNoRows) || err == nil && !bot.enabled {
		errorResult(404, "BOT_NOT_FOUND", "Bot not found or disabled").write(w)
		return
	}
	if err != nil {
		errorResult(503, "DATABASE_UNAVAILABLE", "Could not load bot").write(w)
		return
	}
	grant, err := g.repo.grant(ctx, bot.id, worker.id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		errorResult(503, "DATABASE_UNAVAILABLE", "Could not load grant").write(w)
		return
	}
	if !grant.enabled || !grant.allowProactive {
		errorResult(403, "FORBIDDEN", "Worker is not authorized for proactive messages on this bot").write(w)
		return
	}
	stopBody := timeStage(r.Context(), "read_body")
	body, result := readWireBody(w, r)
	stopBody()
	if result.status != 0 {
		result.write(w)
		return
	}
	scene, targetID := body.text("scene"), jsTrim(body.text("targetId"))
	message := normalizeMessage(body.object("message"))
	if !platformScene(bot.platform, scene) || oneOf(targetID, "", ".", "..") || message == nil || message.text("type") == "stream" {
		errorResult(400, "INVALID_PAYLOAD", "Invalid scene, targetId, or message").write(w)
		return
	}
	allowed := func(grant workerGrant) bool {
		return grant.allowProactive && oneOf(scene, grant.proactiveScenes...)
	}
	if !allowed(grant) {
		errorResult(403, "SCENE_FORBIDDEN", "Proactive push to scene \""+scene+"\" is not permitted").write(w)
		return
	}
	tagRequest(ctx, bot.id, worker.id, bot.platform, scene)
	target := deliveryTarget{scene: scene, conversation: targetID}
	fingerprint := wireObject{property("op", "proactive"), property("botId", bot.id), property("scene", scene), property("targetId", targetID)}
	if body.has("threadId") {
		thread, ok := safeInteger(body.get("threadId"))
		if !ok || thread <= 0 || bot.platform != "telegram" {
			errorResult(400, "INVALID_PAYLOAD", "threadId must be a positive integer on Telegram bots").write(w)
			return
		}
		target.thread = thread
		fingerprint.set("threadId", thread)
	}
	if message.flag("isWakeup") && (bot.platform != "qq" || scene != "c2c") {
		errorResult(400, "INVALID_PAYLOAD", "`isWakeup` recall is only supported for QQ C2C proactive messages").write(w)
		return
	}
	fingerprint.set("message", message)
	g.idempotent(r, worker, fingerprint, func() apiResponse {
		stopResolve := timeStage(ctx, "resolve_target")
		conversation, failure := g.resolveTarget(ctx, bot, target.scene, target.conversation)
		stopResolve()
		if failure.status != 0 {
			return failure
		}
		target.conversation = conversation
		return g.deliver(ctx, worker, bot, target, message, allowed)
	}).write(w)
}

func (g *gateway) authorizeDelivery(ctx context.Context, worker workerIdentity, bot botRecord, allowed func(workerGrant) bool) apiResponse {
	current, botErr := g.repo.bot(ctx, bot.id)
	grant, grantErr := g.repo.grant(ctx, bot.id, worker.id)
	workerEnabled, workerErr := g.repo.hasWorker(ctx, worker)
	if (botErr != nil && !errors.Is(botErr, sql.ErrNoRows)) || (grantErr != nil && !errors.Is(grantErr, sql.ErrNoRows)) || workerErr != nil {
		return rejected("Could not recheck bot and grant before delivery", true).response(bot.platform)
	}
	if !current.enabled || current.platform != bot.platform || current.updatedAt != bot.updatedAt ||
		current.credentials != bot.credentials || !workerEnabled || !grant.enabled || !allowed(grant) {
		return errorResult(403, "SCENE_FORBIDDEN", "Bot or grant changed before sending the message")
	}
	return apiResponse{}
}

func (g *gateway) deliver(ctx context.Context, worker workerIdentity, bot botRecord, target deliveryTarget, message wireObject, allowed func(workerGrant) bool) (result apiResponse) {
	kind := message.text("type")
	adapter := g.platforms[bot.platform]
	if adapter.planText != nil && target.textParts == nil {
		target.textParts = adapter.planText(message)
	}
	attachments := 0
	if kind == "mediaGroup" {
		attachments = messageCount(message)
	} else if kind == "media" {
		attachments = 1
		kind = message.text("mediaType")
	}
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "sendMessage (" + kind + ")", alertInstance: bot.createdAt, BotID: bot.id, WorkerID: worker.id,
		Platform: bot.platform, Scene: target.scene, MessageCount: max(messageCount(message), len(target.textParts)), AttachmentCount: attachments})
	defer func() { span.finishPlatform(result) }()
	authorize := func() apiResponse {
		return g.authorizeDelivery(ctx, worker, bot, allowed)
	}
	if denied := authorize(); denied.status != 0 {
		return denied
	}
	if extra := message.object("extraBody"); extra != nil {
		bound, err := g.repo.bindButtons(ctx, extra, bot, worker.id, target, "")
		if err != nil {
			return deliveryFailed("Could not bind callback buttons")
		}
		message = append(wireObject(nil), message...)
		message.set("extraBody", bound)
	}
	if adapter.send == nil {
		return rejected("Unsupported delivery platform", false).response(bot.platform)
	}
	return adapter.send(ctx, worker, bot, target, message, authorize)
}

package main

import (
	"context"
	"net/http"
	"time"
)

func (g *gateway) adminSimulateRoute(w http.ResponseWriter, r *http.Request) {
	bot, body, ok := g.adminDebugInput(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	scene, text := body.text("scene"), jsTrim(body.text("text"))
	tagRequest(ctx, bot.id, "", bot.platform, scene)
	if bot.platform == "telegram" {
		cred, valid := g.repo.telegramCredentials(bot)
		if !valid {
			adminError(w, 422, "Invalid Telegram bot credentials")
			return
		}
		if text, valid = telegramText(text, scene, cred); !valid || text == "" {
			writeJSON(w, 200, map[string]string{"code": "ROUTE_IGNORED", "outcome": "skipped"})
			return
		}
	}
	table, err := g.routingTable(ctx, bot.id)
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	decision := matchMessageRoute(table, bot, scene, text)
	result := map[string]any{"code": decision.code, "outcome": firstText(decision.outcome, "ok")}
	if decision.worker.id != "" {
		result["workerId"], result["workerName"], result["command"] = decision.worker.id, decision.worker.name, decision.command
	}
	if decision.reply != "" {
		result["gatewayReply"] = decision.reply
	}
	writeJSON(w, 200, result)
}

func (g *gateway) adminTestSend(w http.ResponseWriter, r *http.Request) {
	bot, body, ok := g.adminDebugInput(w, r)
	if !ok {
		return
	}
	adapter := g.platforms[bot.platform]
	if adapter.send == nil {
		adminError(w, 400, "Unsupported delivery platform")
		return
	}
	target := deliveryTarget{scene: body.text("scene"), conversation: actionID(body.get("targetId"))}
	if target.conversation == "" || body.has("threadId") && (bot.platform != "telegram" || body.number("threadId") <= 0) {
		adminError(w, 400, "Invalid target ID or Telegram thread ID")
		return
	}
	target.thread = body.number("threadId")
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	tagRequest(ctx, bot.id, "", bot.platform, target.scene)
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "adminTestSend", alertInstance: bot.createdAt,
		BotID: bot.id, Platform: bot.platform, Scene: target.scene, MessageCount: 1})
	conversation, failure := g.resolveTarget(ctx, bot, target.scene, target.conversation)
	if failure.status != 0 {
		span.finishPlatform(failure)
		failure.write(w)
		return
	}
	target.conversation = conversation
	authorize := func() apiResponse {
		current, err := g.repo.bot(ctx, bot.id)
		if err != nil || !current.enabled || current.createdAt != bot.createdAt || current.credentials != bot.credentials {
			return errorResult(409, "BOT_CHANGED", "Bot changed before the test send")
		}
		return apiResponse{}
	}
	message := wireObject{property("type", "text"), property("text", body.text("text"))}
	result := adapter.send(ctx, workerIdentity{}, bot, target, message, authorize)
	span.finishPlatform(result)
	result.write(w)
}

func (g *gateway) adminDebugInput(w http.ResponseWriter, r *http.Request) (botRecord, wireObject, bool) {
	bot, err := g.repo.bot(r.Context(), r.PathValue("id"))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return bot, nil, false
	}
	if !bot.enabled {
		adminError(w, 409, "Bot is disabled")
		return bot, nil, false
	}
	body, ok := adminReadBody(w, r)
	if ok && (!platformScene(bot.platform, body.text("scene")) || !textField(body, "text", false, 4096)) {
		adminError(w, 400, "Invalid scene or text (1–4096 characters required)")
		ok = false
	}
	return bot, body, ok
}

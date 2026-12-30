package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"
)

var (
	actionIDPattern      = regexp.MustCompile(`^[A-Za-z0-9@_-][A-Za-z0-9_.!+=:@-]{0,255}$`)
	joinRequestIDPattern = regexp.MustCompile(`^[A-Za-z0-9_+=/-]{1,512}$`)
	actionExpiryPattern  = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$`)
)

func actionID(value any) string {
	id, ok := value.(string)
	if !ok {
		if n, valid := safeInteger(value); valid {
			id = strconv.FormatInt(n, 10)
		}
	}
	if !actionIDPattern.MatchString(id) {
		return ""
	}
	return id
}

func actionTarget(body wireObject) wireObject {
	scene, id := body.text("scene"), actionID(body.get("targetId"))
	if !validScene(scene) || id == "" {
		return nil
	}
	return wireObject{property("scene", scene), property("targetId", id)}
}

func actionMessageIDs(items any) []string {
	values, ok := items.([]any)
	if !ok || len(values) < 1 || len(values) > 100 {
		return nil
	}
	ids := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		id := actionID(value)
		if id == "" || seen[id] {
			return nil
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids
}

func normalizeAction(body wireObject) wireObject {
	kind, cursor := body.text("action"), body.text("cursor")
	if value, stringValue := body.get("cursor").(string); body.has("cursor") && (!stringValue || truncateUTF16(value, 1024) != value) {
		return nil
	}
	action := wireObject{property("action", kind)}
	switch kind {
	case "listMarkdownImages":
		if cursor != "" {
			action.set("cursor", cursor)
		}
		return action
	case "deleteMarkdownImage":
		if id := actionID(body.get("imageId")); id != "" {
			action.set("imageId", id)
			return action
		}
		return nil
	case "uploadMarkdownImage":
		if dest, id := body.text("destination"), body.text("mediaId"); oneOf(dest, "qq", "imageHost") && signedMediaID.MatchString(id) {
			action.set("destination", dest)
			action.set("mediaId", id)
			return action
		}
		return nil
	}
	chat := actionTarget(body)
	if chat == nil {
		return nil
	}
	switch kind {
	case "deleteMessages", "forward", "copy":
		ids := actionMessageIDs(body.get("messageIds"))
		if ids == nil {
			return nil
		}
		chat.set("action", kind)
		if kind == "deleteMessages" {
			chat.set("messageIds", ids)
			return chat
		}
		source, thread := actionTarget(body.object("source")), body.number("threadId")
		if source == nil || body.has("threadId") && thread < 1 {
			return nil
		}
		chat.set("source", source)
		chat.set("messageIds", ids)
		if thread > 0 {
			chat.set("threadId", thread)
		}
		return chat
	case "openChannelDm":
		if user := actionID(body.get("userId")); chat.text("scene") == "channelDm" && user != "" {
			chat.set("action", kind)
			chat.set("userId", user)
			return chat
		}
		return nil
	case "groupMembers", "groupJoinRequests", "groupMuteStatus", "groupMember", "setGroupMute", "decideGroupJoinRequest":
		return normalizeGroupAction(chat, body, kind, cursor)
	case "getChatMember", "banChatMember", "unbanChatMember", "approveChatJoinRequest", "declineChatJoinRequest":
		return normalizeTelegramMemberAction(chat, body, kind)
	}
	id := actionID(body.get("messageId"))
	if id == "" {
		return nil
	}
	chat.set("messageId", id)
	chat.set("action", kind)
	switch kind {
	case "setMessageReaction":
		emoji, custom := body.text("emoji"), body.text("customEmojiId")
		if body.has("emoji") && (!textField(body, "emoji", false, 32) || body.has("customEmojiId")) ||
			body.has("customEmojiId") && (len(custom) > 40 || !telegramNumericID.MatchString(custom) || custom[0] == '-') || !booleanField(body, "isBig") {
			return nil
		}
		if emoji != "" {
			chat.set("emoji", emoji)
		}
		if custom != "" {
			chat.set("customEmojiId", custom)
		}
		if body.flag("isBig") {
			chat.set("isBig", true)
		}
	case "pin", "unpin":
		if !booleanField(body, "silent") {
			return nil
		}
		if body.flag("silent") {
			chat.set("silent", true)
		}
	case "editMedia":
		message := normalizeMessage(body.object("message"))
		if message.text("type") != "media" || !oneOf(message.text("mediaType"), "image", "video", "animation", "audio", "file") ||
			!textField(message, "text", true, 1024) {
			return nil
		}
		chat.set("message", message)
	case "editText", "editCaption", "editKeyboard":
		extra, valid := normalizeExtra(body)
		if !valid {
			return nil
		}
		if kind != "editKeyboard" {
			text, ok := body.get("text").(string)
			limit := 1024
			if kind == "editText" {
				limit = 4096
			}
			if !ok || !textField(body, "text", kind == "editCaption", limit) {
				return nil
			}
			chat.set("text", text)
		}
		if extra != nil {
			chat.set("extraBody", extra)
		}
	default:
		return nil
	}
	return chat
}

func normalizeTelegramMemberAction(chat, body wireObject, kind string) wireObject {
	member := actionID(body.get("memberId"))
	if _, valid := telegramID(member); !valid || kind != "getChatMember" && !oneOf(chat.text("scene"), "group", "channel") {
		return nil
	}
	chat.set("action", kind)
	chat.set("memberId", member)
	if kind == "banChatMember" {
		if !booleanField(body, "revokeMessages") {
			return nil
		}
		if body.has("revokeMessages") {
			chat.set("revokeMessages", body.flag("revokeMessages"))
		}
		if body.has("until") {
			until := body.text("until")
			expiry, err := time.Parse(time.RFC3339Nano, until)
			if err != nil || !actionExpiryPattern.MatchString(until) {
				return nil
			}
			chat.set("until", expiry.UTC().Format(apiTimeLayout))
		}
	}
	return chat
}

func normalizeGroupAction(chat, body wireObject, kind, cursor string) wireObject {
	if chat.text("scene") != "group" {
		return nil
	}
	chat.set("action", kind)
	switch kind {
	case "groupMuteStatus":
		return chat
	case "groupMembers", "groupJoinRequests":
		if cursor != "" {
			chat.set("cursor", cursor)
		}
		if body.has("limit") {
			limit := body.number("limit")
			if kind != "groupJoinRequests" || limit < 1 || limit > 50 {
				return nil
			}
			chat.set("limit", limit)
		}
		return chat
	}
	id := actionID(body.get("memberId"))
	if id == "" {
		return nil
	}
	chat.set("memberId", id)
	switch kind {
	case "setGroupMute":
		op, until := body.text("operation"), body.text("until")
		if !oneOf(op, "add", "update", "del") {
			return nil
		}
		chat.set("operation", op)
		if op == "del" {
			if body.has("until") {
				return nil
			}
		} else {
			expiry, err := time.Parse(time.RFC3339Nano, until)
			if err != nil || !actionExpiryPattern.MatchString(until) {
				return nil
			}
			chat.set("until", expiry.UTC().Format(apiTimeLayout))
		}
	case "decideGroupJoinRequest":
		decision, reqID, reason := body.text("decision"), body.text("requestId"), body.text("reason")
		_, reasonIsString := body.get("reason").(string)
		if !oneOf(decision, "approve", "decline") || !joinRequestIDPattern.MatchString(reqID) ||
			body.has("reason") && (!reasonIsString || decision != "decline" || truncateUTF16(reason, 400) != reason) {
			return nil
		}
		chat.set("decision", decision)
		chat.set("requestId", reqID)
		if reason != "" {
			chat.set("reason", reason)
		}
	}
	return chat
}

func (g *gateway) action(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Minute)
	defer cancel()
	r = r.WithContext(ctx)
	bot, err := g.repo.bot(ctx, r.PathValue("botId"))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		fail(w, 503, "DATABASE_UNAVAILABLE", "Could not load bot")
		return
	}
	if !bot.enabled {
		fail(w, 404, "BOT_NOT_FOUND", "Bot not found or disabled")
		return
	}
	body, failure := readWireBody(w, r)
	action := normalizeAction(body)
	if failure.status == http.StatusRequestEntityTooLarge {
		failure.write(w)
		return
	}
	if action == nil {
		fail(w, 400, "INVALID_ACTION", "Invalid platform action")
		return
	}
	scene, source := action.text("scene"), action.object("source")
	allowed := func(grant workerGrant) bool {
		return grant.allowManage && (scene == "" || platformScene(bot.platform, scene) && oneOf(scene, grant.allowedScenes...)) &&
			(source == nil || platformScene(bot.platform, source.text("scene")) && oneOf(source.text("scene"), grant.allowedScenes...) &&
				grant.allowProactive && oneOf(scene, grant.proactiveScenes...))
	}
	grant, err := g.repo.grant(ctx, bot.id, worker.id)
	if err != nil || !grant.enabled || !allowed(grant) {
		fail(w, 403, "FORBIDDEN", "Platform action is not authorized")
		return
	}
	tagRequest(ctx, bot.id, worker.id, bot.platform, scene)
	fp := wireObject{property("op", "action"), property("botId", bot.id), property("action", action)}
	g.idempotent(r, worker, fp, func() (result apiResponse) {
		ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: action.text("action"), alertInstance: bot.createdAt, BotID: bot.id, WorkerID: worker.id, Platform: bot.platform, Scene: scene})
		defer func() { span.finishPlatform(result) }()
		if scene != "" {
			outgoing := append(wireObject(nil), action...)
			target, failure := g.resolveTarget(ctx, bot, scene, action.text("targetId"))
			if failure.status != 0 {
				return failure
			}
			outgoing.set("targetId", target)
			if source != nil {
				if source.text("scene") != scene || source.text("targetId") != action.text("targetId") {
					target, failure = g.resolveTarget(ctx, bot, source.text("scene"), source.text("targetId"))
					if failure.status != 0 {
						return failure
					}
				}
				outgoing.set("source", wireObject{property("scene", source.text("scene")), property("targetId", target)})
			}
			action = outgoing
		}
		if denied := g.authorizeDelivery(ctx, worker, bot, allowed); denied.status != 0 {
			if denied.status == http.StatusForbidden {
				return errorResult(403, "FORBIDDEN", "Bot or grant changed before executing the action")
			}
			return denied
		}
		if execute := g.platforms[bot.platform].action; execute != nil {
			return execute(ctx, worker, bot, action)
		}
		return actionFailed("Unsupported action platform")
	}).write(w)
}

func actionResult(data any) apiResponse {
	return successResult(map[string]any{"ok": true, "data": data})
}

func actionFailed(message string) apiResponse {
	return errorResult(http.StatusUnprocessableEntity, "ACTION_FAILED", message)
}

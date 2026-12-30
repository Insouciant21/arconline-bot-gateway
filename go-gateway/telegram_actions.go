package main

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
)

func telegramID(id string) (int64, bool) {
	n, err := strconv.ParseUint(id, 10, 53)
	return int64(n), err == nil && n > 0 && id[0] != '0'
}

func addEditOptions(fields map[string]any, extra wireObject, keys ...string) {
	for _, key := range keys {
		if extra.has(key) {
			fields[key] = extra.get(key)
		}
	}
}

func (g *gateway) telegramAction(ctx context.Context, worker workerIdentity, bot botRecord, action wireObject) apiResponse {
	cred, ok := g.repo.telegramCredentials(bot)
	if !ok {
		return rejected("Invalid Telegram bot credentials", false).response("telegram")
	}
	kind := action.text("action")
	fields := map[string]any{"chat_id": action.text("targetId")}
	if action.has("messageId") {
		id, valid := telegramID(action.text("messageId"))
		if !valid {
			return actionFailed("Telegram message IDs must be positive integers")
		}
		fields["message_id"] = id
	}
	var method string
	var files []multipartAttachment
	message := action.object("message")
	extra := action.object("extraBody")
	if kind == "editMedia" {
		extra = message.object("extraBody")
	}
	if extra != nil && oneOf(kind, "editText", "editCaption", "editKeyboard", "editMedia") {
		target := deliveryTarget{scene: action.text("scene"), conversation: action.text("targetId")}
		bound, err := g.repo.bindButtons(ctx, extra, bot, worker.id, target, action.text("messageId"))
		if err != nil {
			return actionFailed("Could not bind callback buttons")
		}
		extra = bound
	}
	switch kind {
	case "forward", "copy", "deleteMessages":
		values, _ := action.get("messageIds").([]string)
		ids := make([]int64, len(values))
		for i, value := range values {
			var valid bool
			ids[i], valid = telegramID(value)
			if !valid {
				return actionFailed("Telegram message IDs must be positive integers")
			}
		}
		fields["message_ids"] = ids
		if kind == "deleteMessages" {
			method = "deleteMessages"
			if len(ids) == 1 {
				method = "deleteMessage"
				delete(fields, "message_ids")
				fields["message_id"] = ids[0]
			}
			break
		}
		slices.Sort(ids)
		method = kind + "Messages"
		fields["from_chat_id"] = action.object("source").text("targetId")
		if thread := action.number("threadId"); thread != 0 {
			fields["message_thread_id"] = thread
		}
		var sent []telegramSent
		if failure := g.tg.call(ctx, cred.BotToken, method, fields, nil, &sent); failure != nil {
			return failure.response("telegram")
		}
		sentIDs := telegramMessageIDs(sent)
		if sentIDs == nil || len(sentIDs) > len(ids) {
			return (&deliveryError{message: "Telegram " + method + " returned an invalid result", unknown: true}).response("telegram")
		}
		result := map[string]any{"messageIds": sentIDs}
		if len(sentIDs) < len(ids) {
			result["partial"] = true
		}
		return actionResult(result)
	case "pin", "unpin":
		method = kind + "ChatMessage"
		if kind == "pin" && action.flag("silent") {
			fields["disable_notification"] = true
		}
	case "editText":
		method = "editMessageText"
		fields["text"] = action.text("text")
		addEditOptions(fields, extra, "parse_mode", "entities", "link_preview_options", "reply_markup")
	case "editCaption":
		method = "editMessageCaption"
		fields["caption"] = action.text("text")
		addEditOptions(fields, extra, "parse_mode", "caption_entities", "show_caption_above_media", "reply_markup")
	case "editKeyboard":
		method = "editMessageReplyMarkup"
		addEditOptions(fields, extra, "reply_markup")
	case "editMedia":
		method = "editMessageMedia"
		addEditOptions(fields, extra, "reply_markup")
		_, field := telegramMediaMethod(message.text("mediaType"))
		mediaRef := message.object("media")
		media := map[string]any{"type": field, "media": mediaReference(mediaRef)}
		if message.has("text") {
			media["caption"] = message.text("text")
		}
		addEditOptions(media, extra, "parse_mode", "caption_entities", "show_caption_above_media")
		if mediaID := mediaRef.text("mediaId"); mediaID != "" {
			stored, err := g.media.open(worker.id, mediaID)
			if err != nil {
				return actionFailed("Media not found or expired")
			}
			defer stored.close()
			files = []multipartAttachment{{field: "replacement", name: telegramFileName(message.text("fileName"), "media", stored), source: stored}}
			media["media"] = "attach://replacement"
		}
		fields["media"] = media
	default:
		return rejected("This action requires a QQ bot", false).response("telegram")
	}
	var result json.RawMessage
	if failure := g.tg.call(ctx, cred.BotToken, method, fields, files, &result); failure != nil {
		return failure.response("telegram")
	}
	if oneOf(kind, "editText", "editCaption", "editKeyboard", "editMedia") {
		return actionResult(map[string]string{"messageId": action.text("messageId")})
	}
	return actionResult(result)
}

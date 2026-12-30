package main

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"
)

var telegramTextReserved = []string{
	"chat_id", "text", "message_thread_id", "reply_parameters", "business_connection_id", "direct_messages_topic_id",
}
var telegramMediaReserved = []string{
	"chat_id", "photo", "video", "voice", "document", "audio", "animation", "sticker", "video_note", "caption",
	"message_thread_id", "reply_parameters", "business_connection_id", "direct_messages_topic_id", "media", "text",
}

type telegramSent struct {
	ID *int64 `json:"message_id"`
}

func telegramMediaMethod(kind string) (method, field string) {
	switch kind {
	case "image", "":
		return "sendPhoto", "photo"
	case "video":
		return "sendVideo", "video"
	case "voice":
		return "sendVoice", "voice"
	case "file":
		return "sendDocument", "document"
	case "audio":
		return "sendAudio", "audio"
	case "animation":
		return "sendAnimation", "animation"
	case "sticker":
		return "sendSticker", "sticker"
	default:
		return "sendVideoNote", "video_note"
	}
}

func telegramTargetFields(fields map[string]any, target deliveryTarget, reply bool) {
	fields["chat_id"] = target.conversation
	if target.thread > 0 {
		fields["message_thread_id"] = target.thread
	}
	if reply {
		if id, err := strconv.ParseUint(target.replyTo, 10, 53); err == nil {
			fields["reply_parameters"] = map[string]any{"message_id": id, "allow_sending_without_reply": true}
		}
	}
}

func telegramResult(sent telegramSent) apiResponse {
	body := map[string]any{"ok": true}
	if sent.ID != nil {
		body["messageId"] = strconv.FormatInt(*sent.ID, 10)
	}
	return successResult(body)
}

func (g *gateway) telegramText(ctx context.Context, token string, target deliveryTarget, text string, extra wireObject, authorize func() apiResponse) apiResponse {
	fields := allowedExtra(extra, telegramTextReserved)
	telegramTargetFields(fields, target, true)
	fields["text"] = text
	if denied := authorize(); denied.status != 0 {
		return denied
	}
	var sent telegramSent
	if failure := g.tg.call(ctx, token, "sendMessage", fields, nil, &sent); failure != nil {
		return failure.response("telegram")
	}
	return telegramResult(sent)
}

func (g *gateway) sendTelegram(ctx context.Context, worker workerIdentity, bot botRecord, target deliveryTarget, message wireObject, authorize func() apiResponse) apiResponse {
	cred, valid := g.repo.telegramCredentials(bot)
	if !valid {
		return rejected("Invalid Telegram bot credentials", false).response("telegram")
	}
	token := cred.BotToken
	switch message.text("type") {
	case "text":
		if len(target.textParts) > 0 {
			return g.sendTelegramMarkdown(ctx, token, target, message.object("extraBody"), authorize)
		}
		return g.telegramText(ctx, token, target, message.text("text"), message.object("extraBody"), authorize)
	case "typing":
		if target.scene == "channel" {
			return rejected("Telegram channels do not show typing status", false).response("telegram")
		}
		fields := map[string]any{"action": "typing"}
		telegramTargetFields(fields, target, false)
		if denied := authorize(); denied.status != 0 {
			return denied
		}
		if failure := g.tg.call(ctx, token, "sendChatAction", fields, nil, nil); failure != nil {
			return failure.response("telegram")
		}
		return telegramResult(telegramSent{})
	case "mediaGroup":
		return g.telegramAlbum(ctx, worker, token, target, message, authorize)
	case "media":
		return g.telegramMedia(ctx, worker, token, target, message, authorize)
	case "poll":
		return g.telegramPoll(ctx, token, target, message, authorize)
	default:
		return rejected("This message type requires a QQ bot", false).response("telegram")
	}
}

func (g *gateway) sendTelegramMarkdown(ctx context.Context, token string, target deliveryTarget, extra wireObject, authorize func() apiResponse) apiResponse {
	fields := allowedExtra(extra, telegramTextReserved)
	telegramTargetFields(fields, target, true)
	fields["parse_mode"] = "HTML"
	ids := make([]string, 0, len(target.textParts))
	partial := func(failure apiResponse) apiResponse {
		if len(ids) == 0 {
			if failure.unknown {
				failure.consumed = 1
			}
			return failure
		}
		result := successResult(map[string]any{"ok": true, "partial": true, "messageId": ids[0], "messageIds": ids})
		result.consumed = len(ids)
		if failure.unknown {
			result.consumed++
		}
		return result
	}
	for i, part := range target.textParts {
		if denied := authorize(); denied.status != 0 {
			return partial(denied)
		}
		if i == 1 {
			// Buttons and the reply reference belong on the first message only.
			delete(fields, "reply_markup")
			delete(fields, "reply_parameters")
		}
		fields["text"] = part
		var sent telegramSent
		if failure := g.tg.call(ctx, token, "sendMessage", fields, nil, &sent); failure != nil {
			return partial(failure.response("telegram"))
		}
		if len(target.textParts) == 1 {
			return telegramResult(sent)
		}
		if sent.ID == nil || *sent.ID <= 0 || *sent.ID >= 1<<53 {
			return partial((&deliveryError{message: "Telegram sendMessage returned an invalid message ID", unknown: true}).response("telegram"))
		}
		ids = append(ids, strconv.FormatInt(*sent.ID, 10))
	}
	return successResult(map[string]any{"ok": true, "messageId": ids[0], "messageIds": ids})
}

func mediaReference(media wireObject) string {
	if ref := media.text("url"); ref != "" {
		return ref
	}
	return media.text("fileId")
}

func (g *gateway) telegramMedia(ctx context.Context, worker workerIdentity, token string, target deliveryTarget, message wireObject, authorize func() apiResponse) apiResponse {
	kind, source := message.text("mediaType"), message.object("media")
	method, field := telegramMediaMethod(kind)
	fields := allowedExtra(message.object("extraBody"), telegramMediaReserved)
	telegramTargetFields(fields, target, true)
	overflow := message.text("text")
	if overflow != "" && kind != "sticker" && kind != "videoNote" && utf8.RuneCountInString(overflow) <= 1024 {
		fields["caption"], overflow = overflow, ""
	}
	var uploads []multipartAttachment
	if id := source.text("mediaId"); id != "" {
		stored, err := g.media.open(worker.id, id)
		if err != nil {
			return deliveryFailed("Media not found or expired")
		}
		defer stored.close()
		uploads = []multipartAttachment{{field: field, name: telegramFileName(message.text("fileName"), "media", stored), source: stored}}
	} else {
		if kind == "videoNote" && source.text("url") != "" {
			return rejected("Telegram video notes require an upload or a fileId", false).response("telegram")
		}
		fields[field] = mediaReference(source)
	}
	if denied := authorize(); denied.status != 0 {
		return denied
	}
	var sent telegramSent
	if failure := g.tg.call(ctx, token, method, fields, uploads, &sent); failure != nil {
		if fallback := message.text("fallbackText"); fallback != "" && !failure.unknown && !failure.retryable &&
			failure.upstreamStatus != http.StatusForbidden && failure.platformCode != http.StatusForbidden {
			result := g.telegramText(ctx, token, target, fallback, nil, authorize)
			if result.status == http.StatusOK {
				result.body.(map[string]any)["fallbackUsed"] = true
			}
			return result
		}
		return failure.response("telegram")
	}
	result := telegramResult(sent)
	if overflow != "" {
		if followup := g.telegramText(ctx, token, target, overflow, nil, authorize); followup.status != http.StatusOK {
			result.body.(map[string]any)["partial"] = true
		}
	}
	return result
}

func telegramFileName(name, prefix string, source fileSource) string {
	if name != "" {
		return name
	}
	if source.name != "" {
		return source.name
	}
	return qqFileName(prefix, source, false)
}

func (g *gateway) telegramAlbum(ctx context.Context, worker workerIdentity, token string, target deliveryTarget, message wireObject, authorize func() apiResponse) apiResponse {
	fields := allowedExtra(message.object("extraBody"), telegramMediaReserved)
	telegramTargetFields(fields, target, true)
	items, _ := message.get("media").([]any)
	group := make([]map[string]any, 0, len(items))
	uploads := make([]multipartAttachment, 0, len(items))
	defer func() {
		for _, file := range uploads {
			file.source.close()
		}
	}()
	for index, item := range items {
		source := item.(wireObject)
		_, field := telegramMediaMethod(source.text("mediaType"))
		reference := mediaReference(source)
		if id := source.text("mediaId"); id != "" {
			stored, err := g.media.open(worker.id, id)
			if err != nil {
				return deliveryFailed("Album attachment not found or expired")
			}
			part := fmt.Sprintf("album_%s_%d", field, index)
			uploads = append(uploads, multipartAttachment{field: part, name: telegramFileName("", field, stored), source: stored})
			if field == "photo" && !strings.HasPrefix(stored.contentType, "image/") {
				return deliveryFailed("An album attachment must be an image")
			}
			if field == "photo" && stored.size > telegramPhotoMax {
				return deliveryFailed("An album photo exceeds 10 MiB")
			}
			if field != "photo" && stored.size > telegramMediaMax {
				return deliveryFailed("An album attachment exceeds 50 MiB")
			}
			reference = "attach://" + part
		}
		media := map[string]any{"type": field, "media": reference}
		caption := source.text("text")
		if !source.has("text") && index == 0 {
			caption = message.text("text")
		}
		if caption != "" {
			media["caption"] = caption
		}
		group = append(group, media)
	}
	fields["media"] = group
	if denied := authorize(); denied.status != 0 {
		return denied
	}
	var sent []telegramSent
	if failure := g.tg.call(ctx, token, "sendMediaGroup", fields, uploads, &sent); failure != nil {
		return failure.response("telegram")
	}
	ids := telegramMessageIDs(sent)
	if len(sent) != len(group) || ids == nil {
		return (&deliveryError{message: "Telegram sendMediaGroup returned an incomplete result", unknown: true}).response("telegram")
	}
	return successResult(map[string]any{"ok": true, "messageId": ids[0], "messageIds": ids})
}

func telegramMessageIDs(sent []telegramSent) []string {
	if sent == nil {
		return nil
	}
	ids := make([]string, len(sent))
	for i, msg := range sent {
		if msg.ID == nil || *msg.ID < 0 || *msg.ID >= 1<<53 {
			return nil
		}
		ids[i] = strconv.FormatInt(*msg.ID, 10)
	}
	return ids
}

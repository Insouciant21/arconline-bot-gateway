package main

import (
	"context"
	"crypto/hmac"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

func (g *gateway) readTelegramWebhook(w http.ResponseWriter, r *http.Request, bot botRecord) (int, any, *inboundEvent) {
	secret := r.Header.Get("X-Telegram-Bot-Api-Secret-Token")
	cred, valid := g.repo.telegramCredentials(bot)
	if !valid || secret == "" || !hmac.Equal([]byte(secret), []byte(cred.WebhookSecret)) {
		return 401, map[string]string{"error": "Invalid webhook secret"}, nil
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, webhookBodyMax))
	if err != nil {
		return 400, map[string]string{"error": "Could not read webhook body"}, nil
	}
	frame, err := decodeWire(raw)
	if err != nil {
		return 400, map[string]string{"error": "Invalid JSON"}, nil
	}
	return 200, map[string]bool{"ok": true}, g.telegramInbound(cred, wireRecord(frame))
}

const telegramCallbackWait = 2 * time.Second

type callbackAnswer struct {
	text      string
	showAlert bool
}

func telegramCallbackAnswer(body wireObject) callbackAnswer {
	if !textField(body, "text", true, 200) || !booleanField(body, "showAlert") {
		return callbackAnswer{}
	}
	return callbackAnswer{text: body.text("text"), showAlert: body.flag("showAlert")}
}

var (
	telegramMention = regexp.MustCompile(`(?s)^@([A-Za-z0-9_]+)(?:\s+(.*))?$`)
	telegramAddress = regexp.MustCompile(`(?s)^(/[A-Za-z0-9_]+)@([A-Za-z0-9_]{3,32})(\s.*)?$`)
)

var telegramServiceFields = []string{
	"new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo",
	"group_chat_created", "supergroup_chat_created", "channel_chat_created", "message_auto_delete_timer_changed",
	"migrate_to_chat_id", "migrate_from_chat_id", "pinned_message", "proximity_alert_triggered", "forum_topic_created",
	"forum_topic_edited", "forum_topic_closed", "forum_topic_reopened", "general_forum_topic_hidden", "general_forum_topic_unhidden",
}
var telegramContentFields = []string{
	"document", "video", "animation", "voice", "audio", "sticker", "video_note", "contact", "location", "poll", "venue",
	"dice", "game", "invoice", "paid_media", "giveaway", "story", "checklist", "suggested_post",
}

func telegramText(raw, scene string, cred telegramCredentials) (string, bool) {
	text := jsTrim(raw)
	own := make(map[string]bool)
	for _, name := range append([]string{cred.BotUsername}, cred.BotUsernames...) {
		name = strings.ToLower(strings.TrimPrefix(name, "@"))
		if name != "" {
			own[name] = true
		}
	}
	group := scene != "c2c"
	if group {
		if match := telegramMention.FindStringSubmatch(text); len(match) > 0 {
			if !own[strings.ToLower(match[1])] {
				return "", false
			}
			text = jsTrim(match[2])
		}
	}
	if match := telegramAddress.FindStringSubmatch(text); len(match) > 0 {
		if !own[strings.ToLower(match[2])] && (group || len(own) > 0) {
			return "", false
		}
		text = jsTrim(match[1] + match[3])
	}
	return text, true
}

func telegramAttachment(msg wireObject) []map[string]any {
	for _, key := range []string{"animation", "document", "video", "voice", "audio", "video_note", "sticker", "photo"} {
		raw := msg.object(key)
		kind := key
		switch key {
		case "document":
			kind = "file"
		case "photo":
			kind = "image"
			var area int64
			for _, item := range wireArray(msg.get("photo")) {
				p := wireRecord(item)
				if size := p.number("width") * p.number("height"); size >= area {
					raw, area = p, size
				}
			}
		}
		if raw == nil {
			continue
		}
		result := map[string]any{"type": kind}
		optionalText(result, "fileId", raw, "file_id")
		optionalText(result, "mimeType", raw, "mime_type")
		optionalText(result, "fileName", raw, "file_name")
		optionalNumber(result, "size", raw, "file_size")
		if key == "photo" {
			optionalNumber(result, "width", raw, "width")
			optionalNumber(result, "height", raw, "height")
		}
		return []map[string]any{result}
	}
	return nil
}

func telegramHasContent(msg wireObject) bool {
	return len(wireArray(msg.get("photo"))) != 0 || hasAnyValue(msg, telegramContentFields)
}

func hasAnyValue(msg wireObject, keys []string) bool {
	for _, key := range keys {
		if msg.get(key) != nil {
			return true
		}
	}
	return false
}

func (g *gateway) telegramInbound(cred telegramCredentials, update wireObject) *inboundEvent {
	id, valid := safeInteger(update.get("update_id"))
	if !valid {
		return nil
	}
	for _, key := range []string{"my_chat_member", "chat_join_request", "message_reaction"} {
		if event := update.object(key); event != nil {
			return g.telegramConversationEvent(id, key, event)
		}
	}
	callback := update.object("callback_query")
	msg := callback.object("message")
	var kind, platformEvent string
	if msg == nil {
		for _, key := range []string{"message", "edited_message", "channel_post", "edited_channel_post"} {
			if msg = update.object(key); msg != nil {
				if strings.HasPrefix(key, "edited_") {
					kind = "message.edited"
				}
				if key != "message" {
					platformEvent = key
				}
				break
			}
		}
	}
	chat, from, senderChat := msg.object("chat"), msg.object("from"), msg.object("sender_chat")
	number, chatOK := safeInteger(chat.get("id"))
	messageID, msgOK := safeInteger(msg.get("message_id"))
	scene := telegramChat{Type: chat.text("type"), DirectMessages: chat.flag("is_direct_messages")}.scene()
	if !chatOK || !msgOK || scene == "" {
		return nil
	}
	g.tg.rememberScene(number, scene)
	in := &inboundEvent{id: "tg:" + strconv.FormatInt(id, 10), kind: kind, platformEvent: platformEvent,
		scene: scene, messageID: strconv.FormatInt(messageID, 10), conversation: strconv.FormatInt(number, 10), maxMessages: 20}
	if thread := msg.number("message_thread_id"); msg.flag("is_topic_message") && thread > 0 {
		in.thread = thread
	}
	if callback != nil {
		id := callback.text("id")
		data, hasData := callback.get("data").(string)
		actor, actorOK := safeInteger(callback.object("from").get("id"))
		if id == "" || !hasData || !actorOK {
			return nil
		}
		in.id, in.kind, in.platformEvent = "tg:callback:"+id, "interaction.created", "callback_query"
		in.sender = senderIdentity{ID: strconv.FormatInt(actor, 10)}
		in.interaction = &interactionEvent{ID: id, Data: data}
		date, dateOK := safeInteger(msg.get("date"))
		in.noReply = dateOK && date == 0
		feedback := make(chan callbackAnswer, 1)
		in.callbackFeedback = feedback
		in.ack = func(ctx context.Context) *deliveryError {
			fields := map[string]any{"callback_query_id": id}
			timer := time.NewTimer(telegramCallbackWait)
			defer timer.Stop()
			select {
			case answer := <-feedback:
				if answer.text != "" {
					fields["text"], fields["show_alert"] = answer.text, answer.showAlert
				}
			case <-timer.C:
			}
			ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
			defer cancel()
			return g.tg.call(ctx, cred.BotToken, "answerCallbackQuery", fields, nil, nil)
		}
		return in
	}
	_, hasText := msg.get("text").(string)
	_, hasCaption := msg.get("caption").(string)
	rich := telegramHasContent(msg)
	if !hasText && !hasCaption && (hasAnyValue(msg, telegramServiceFields) || !rich) {
		return nil
	}
	rawText := msg.text("caption")
	if hasText {
		rawText = msg.text("text")
	}
	if in.text, valid = telegramText(rawText, scene, cred); !valid || in.text == "" && !rich && msg.object("reply_to_message") == nil {
		return nil
	}
	in.attachments, in.raw = telegramAttachment(msg), msg
	if senderChat == nil && scene == "channel" {
		senderChat = chat
	}
	user, userOK := safeInteger(from.get("id"))
	chatID, senderChatOK := safeInteger(senderChat.get("id"))
	if senderChatOK && (!userOK || user == chatID || user == 1087968824 || user == 136817688 || user == 777000) {
		in.sender = senderIdentity{ID: strconv.FormatInt(chatID, 10), Kind: "chat", Name: senderChat.text("title"), Username: senderChat.text("username")}
	} else if userOK {
		name := jsTrim(from.text("first_name") + " " + from.text("last_name"))
		in.sender = senderIdentity{ID: strconv.FormatInt(user, 10), Name: firstText(name, from.text("username")), Username: from.text("username")}
	} else {
		return nil
	}
	return in
}

func (g *gateway) telegramConversationEvent(updateID int64, key string, raw wireObject) *inboundEvent {
	chat := raw.object("chat")
	id, ok := safeInteger(chat.get("id"))
	scene := telegramChat{Type: chat.text("type"), DirectMessages: chat.flag("is_direct_messages")}.scene()
	if !ok || id == 0 || scene == "" {
		return nil
	}
	eventID := "tg:" + strconv.FormatInt(updateID, 10)
	in := &inboundEvent{id: eventID, kind: "conversation.updated", platformEvent: key, scene: scene,
		messageID: eventID, conversation: strconv.FormatInt(id, 10), raw: raw, noReply: true, maxMessages: 20}
	from := raw.object("from")
	if key == "message_reaction" {
		messageID, ok := safeInteger(raw.get("message_id"))
		if !ok || messageID <= 0 {
			return nil
		}
		in.kind, in.messageID = "message.reaction", strconv.FormatInt(messageID, 10)
		from = raw.object("user")
		if from == nil {
			from = raw.object("actor_chat")
			in.sender.Kind = "chat"
		}
	}
	actor, ok := safeInteger(from.get("id"))
	if !ok || actor == 0 {
		return nil
	}
	in.sender.ID = strconv.FormatInt(actor, 10)
	in.sender.Username = from.text("username")
	in.sender.Name = firstText(from.text("title"), jsTrim(from.text("first_name")+" "+from.text("last_name")), in.sender.Username)
	g.tg.rememberScene(id, scene)
	return in
}

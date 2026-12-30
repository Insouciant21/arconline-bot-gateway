package main

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	qqChallenge = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	qqUnixTime  = regexp.MustCompile(`^[0-9]{1,20}$`)
	qqMention   = regexp.MustCompile(`^\s*<@!?([A-Za-z0-9_-]+)>\s*`)
)

var qqConversationEvents = []string{
	"FRIEND_ADD", "FRIEND_DEL", "C2C_MSG_RECEIVE", "C2C_MSG_REJECT",
	"GROUP_ADD_ROBOT", "GROUP_DEL_ROBOT", "GROUP_MSG_RECEIVE", "GROUP_MSG_REJECT",
	"GROUP_BOT_RECV_SCOPE_CHANGE", "GROUP_BOT_PROACTIVE_MSG_CHANGE", "GROUP_MEMBER_ROLE_CHANGE",
	"GROUP_BOT_PERMISSION_CHANGE", "GROUP_MEMBER_ADD", "GROUP_MEMBER_DEL", "GROUP_MEMBER_REMOVE", "GROUP_JOIN_REQUEST",
}

func (g *gateway) readQQWebhook(w http.ResponseWriter, r *http.Request, bot botRecord) (int, any, *inboundEvent) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, webhookBodyMax))
	if err != nil {
		return 400, map[string]string{"error": "Could not read webhook body"}, nil
	}
	return g.qqWebhook(r, bot, raw)
}

func qqAttachmentURL(raw string) *url.URL {
	if len(raw) > 2048 || raw == "" {
		return nil
	}
	if strings.HasPrefix(raw, "//") {
		raw = "https:" + raw
	} else if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil || !publicURL(parsed) || parsed.Fragment != "" {
		return nil
	}
	return parsed
}

func qqSigningKey(secret string) ed25519.PrivateKey {
	var seed [ed25519.SeedSize]byte
	for i := range seed {
		seed[i] = secret[i%len(secret)]
	}
	return ed25519.NewKeyFromSeed(seed[:])
}

func (g *gateway) qqWebhook(r *http.Request, bot botRecord, raw []byte) (int, any, *inboundEvent) {
	cred, err := g.repo.credentials(bot.credentials)
	if err != nil {
		return 401, map[string]string{"error": "Invalid QQ bot credentials"}, nil
	}
	signature, timestamp := r.Header.Get("X-Signature-Ed25519"), r.Header.Get("X-Signature-Timestamp")
	key := qqSigningKey(cred.ClientSecret)
	if signature != "" {
		sig, err := hex.DecodeString(signature)
		if err != nil || len(sig) != ed25519.SignatureSize || timestamp == "" ||
			!ed25519.Verify(key.Public().(ed25519.PublicKey), append([]byte(timestamp), raw...), sig) {
			return 401, map[string]string{"error": "Invalid signature"}, nil
		}
	}
	frame, err := decodeWire(raw)
	if err != nil {
		return 400, map[string]string{"error": "Invalid JSON"}, nil
	}
	payload := wireRecord(frame)
	if payload == nil {
		return 400, map[string]string{"error": "Invalid payload"}, nil
	}
	if payload.number("op") == 13 {
		data := payload.object("d")
		token, ts := data.text("plain_token"), data.text("event_ts")
		if !qqChallenge.MatchString(token) || !qqUnixTime.MatchString(ts) {
			return 400, map[string]string{"error": "Invalid validation payload"}, nil
		}
		return 200, map[string]string{"plain_token": token, "signature": hex.EncodeToString(ed25519.Sign(key, []byte(ts+token)))}, nil
	}
	ts, err := strconv.ParseInt(timestamp, 10, 64)
	now := time.Now().Unix()
	if signature == "" || err != nil || !qqUnixTime.MatchString(timestamp) || ts < now-300 || ts > now+300 {
		return 401, map[string]string{"error": "Missing, expired or invalid signature"}, nil
	}
	return 200, map[string]int{"op": 12}, g.qqInbound(cred, payload, "")
}

func (g *gateway) qqInbound(cred qqCredentials, frame wireObject, channelUser string) *inboundEvent {
	op, valid := safeInteger(frame.get("op"))
	data := frame.object("d")
	if !valid || op != 0 || data == nil {
		return nil
	}
	kind, outerID := frame.text("t"), frame.text("id")
	if kind == "INTERACTION_CREATE" || oneOf(kind, qqConversationEvents...) {
		return g.qqConversationEvent(cred, kind, outerID, data)
	}
	messageID, author := data.text("id"), data.object("author")
	if messageID == "" || author.flag("bot") {
		return nil
	}
	in := &inboundEvent{id: messageID, messageID: messageID, platformEvent: kind, text: jsTrim(data.text("content")),
		sender:      senderIdentity{Name: firstText(author.text("member_nickname"), author.text("username"))},
		maxMessages: 5, ttl: time.Hour, raw: safeQQRaw(data)}
	switch kind {
	case "C2C_MESSAGE_CREATE":
		in.scene, in.conversation, in.sender.ID = "c2c", author.text("user_openid"), author.text("user_openid")
		in.platformEvent, in.maxMessages = "", 4
	case "GROUP_AT_MESSAGE_CREATE", "GROUP_MESSAGE_CREATE":
		in.scene, in.conversation = "group", data.text("group_openid")
		in.sender.ID = firstText(author.text("member_openid"), author.text("id"))
		in.privateUser = firstText(author.text("user_openid"), in.sender.ID)
		if oneOf(in.conversation, cred.ExtendedReplyGroups...) {
			in.maxMessages = 50
		}
	case "DIRECT_MESSAGE_CREATE":
		in.scene, in.conversation, in.sender.ID = "channelDm", data.text("guild_id"), author.text("id")
		in.ttl = 5 * time.Minute
	case "AT_MESSAGE_CREATE", "MESSAGE_CREATE":
		in.scene, in.conversation, in.sender.ID = "channel", data.text("channel_id"), author.text("id")
		in.ttl = 5 * time.Minute
	default:
		return nil
	}
	if in.conversation == "" || in.sender.ID == "" {
		return nil
	}
	if ts, err := time.Parse(time.RFC3339Nano, data.text("timestamp")); err == nil {
		in.expiresAt = ts.Add(in.ttl)
	}
	ids := map[string]bool{}
	for _, item := range wireArray(data.get("mentions")) {
		mention := wireRecord(item)
		id := firstText(mention.text("member_openid"), mention.text("id"))
		if mention.flag("is_you") || channelUser != "" && mention.text("id") == channelUser {
			ids[mention.text("member_openid")], ids[mention.text("id")] = true, true
			continue
		}
		if id == "" || mention.text("scope") == "all" {
			continue
		}
		info := map[string]any{"id": id}
		if name := firstText(mention.text("member_nickname"), mention.text("username")); name != "" {
			info["name"] = name
		}
		if bot, ok := mention.get("bot").(bool); ok {
			info["isBot"] = bot
		}
		in.mentions = append(in.mentions, info)
	}
	if in.scene != "c2c" {
		for match := qqMention.FindStringSubmatch(in.text); len(match) > 0 && ids[match[1]]; match = qqMention.FindStringSubmatch(in.text) {
			in.text = jsTrim(in.text[len(match[0]):])
		}
	}
	for _, item := range wireArray(data.get("attachments")) {
		source := wireRecord(item)
		url, valid := source.get("url").(string)
		if !valid {
			continue
		}
		kind := "file"
		if strings.HasPrefix(source.text("content_type"), "image/") {
			kind = "image"
		}
		attachment := map[string]any{"type": kind, "url": url}
		if parsed := qqAttachmentURL(url); parsed != nil && len(in.attachmentURLs) < 16 {
			ref := parsed.String()
			if len(ref) <= 2048 {
				if in.attachmentURLs == nil {
					in.attachmentURLs = make(map[string]string)
				}
				id := "qq_" + sha256Hex(ref)
				in.attachmentURLs[id], attachment["fileId"] = ref, id
			}
		}
		optionalText(attachment, "mimeType", source, "content_type")
		optionalText(attachment, "fileName", source, "filename")
		for _, key := range []string{"size", "width", "height"} {
			optionalNumber(attachment, key, source, key)
		}
		in.attachments = append(in.attachments, attachment)
	}
	if oneOf(in.scene, "c2c", "group") {
		for _, value := range wireArray(data.object("message_scene").get("ext")) {
			text, _ := value.(string)
			key, id, _ := strings.Cut(text, "=")
			if id != "" && oneOf(key, "msg_idx", "ref_msg_idx") {
				if in.reference == nil {
					in.reference = map[string]string{}
				}
				if key == "msg_idx" {
					in.reference["msgIdx"] = id
				} else {
					in.reference["refMsgIdx"] = id
				}
			}
		}
	}
	return in
}

func safeQQRaw(data wireObject) wireObject {
	scene := data.object("message_scene")
	if ext, ok := scene.get("ext").([]any); ok {
		filtered := make([]any, 0, len(ext))
		for _, item := range ext {
			if text, ok := item.(string); ok && !strings.HasPrefix(text, "auth_token=") {
				filtered = append(filtered, text)
			}
		}
		scene = append(wireObject(nil), scene...)
		scene.set("ext", filtered)
		data = append(wireObject(nil), data...)
		data.set("message_scene", scene)
	}
	return data
}

func (g *gateway) qqConversationEvent(cred qqCredentials, event, outerID string, data wireObject) *inboundEvent {
	id := firstText(data.text("id"), outerID)
	actor := firstText(data.text("group_member_openid"), data.text("member_openid"), data.text("user_openid"), data.text("openid"), data.text("op_member_openid"))
	kind, conv := "c2c", actor
	if group := data.text("group_openid"); group != "" {
		kind, conv = "group", group
	} else if channel := data.text("channel_id"); channel != "" {
		kind, conv = "channel", channel
	}
	if id == "" || conv == "" {
		return nil
	}
	ctx := data.object("data")
	resolved := ctx.object("resolved")
	resolvedActor := resolved.text("user_id")
	in := &inboundEvent{id: event + ":" + id, scene: kind, conversation: conv, messageID: id, kind: "conversation.updated", platformEvent: event,
		raw: safeQQRaw(data), maxMessages: 5, sender: senderIdentity{ID: firstText(actor, resolvedActor, conv)}, noReply: true}
	if actor == "" && resolvedActor == "" {
		in.sender.Kind = "chat"
	}
	if kind == "c2c" {
		in.maxMessages = 4
	}
	if kind != "channel" && oneOf(event, "FRIEND_ADD", "C2C_MSG_RECEIVE", "GROUP_ADD_ROBOT", "INTERACTION_CREATE") && outerID != "" {
		in.replyEvent, in.noReply = outerID, false
	}
	if event == "INTERACTION_CREATE" {
		in.kind = "interaction.created"
		in.interaction = &interactionEvent{ID: id, Data: resolved.text("button_data"), ButtonID: firstText(resolved.text("button_id"), resolved.text("feature_id"))}
		interactionType := data.number("type")
		if !data.has("type") {
			interactionType = ctx.number("type")
		}
		if interactionType == 11 || interactionType == 12 {
			in.ack = func(ctx context.Context) *deliveryError {
				_, failure := g.qq.request(ctx, cred, http.MethodPut, "/interactions/"+url.PathEscape(strings.TrimPrefix(id, "INTERACTION_CREATE:")),
					map[string]any{"code": 0}, false, qqTimeout, true)
				return failure
			}
		}
	}
	return in
}

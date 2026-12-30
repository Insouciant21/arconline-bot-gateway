package main

import (
	"context"
	"slices"
	"strings"
	"unicode/utf8"
)

func normalizeTelegramPoll(message *wireObject, body wireObject) bool {
	options, ok := body.get("options").([]any)
	extra, valid := normalizeExtra(body)
	if !ok || len(options) < 1 || len(options) > 12 || !valid || !textField(body, "question", false, 300) {
		return false
	}
	choices := make([]string, 0, len(options))
	for _, option := range options {
		text, ok := option.(string)
		if !ok || strings.TrimSpace(text) == "" || utf8.RuneCountInString(text) > 100 {
			return false
		}
		choices = append(choices, text)
	}
	message.set("question", body.text("question"))
	message.set("options", choices)
	for _, flag := range []string{"anonymous", "multipleAnswers"} {
		if !booleanField(body, flag) {
			return false
		}
		if body.has(flag) {
			message.set(flag, body.flag(flag))
		}
	}
	if body.has("correctOptionIds") {
		raw, ok := body.get("correctOptionIds").([]any)
		if !ok || len(raw) < 1 || len(raw) > len(choices) || len(raw) > 1 && !body.flag("multipleAnswers") {
			return false
		}
		correct := make([]int64, 0, len(raw))
		for _, item := range raw {
			id, ok := safeInteger(item)
			if !ok || id < 0 || id >= int64(len(choices)) || slices.Contains(correct, id) {
				return false
			}
			correct = append(correct, id)
		}
		slices.Sort(correct)
		message.set("correctOptionIds", correct)
	}
	if len(extra) != 0 {
		message.set("extraBody", extra)
	}
	return true
}

func (g *gateway) telegramPoll(ctx context.Context, token string, target deliveryTarget, message wireObject, authorize func() apiResponse) apiResponse {
	// The gateway owns routing, the poll type, and answer indices.
	reserved := []string{"chat_id", "message_thread_id", "reply_parameters", "business_connection_id", "direct_messages_topic_id",
		"question", "options", "type", "correct_option_id", "correct_option_ids", "is_anonymous", "allows_multiple_answers"}
	fields := allowedExtra(message.object("extraBody"), reserved)
	telegramTargetFields(fields, target, true)
	fields["question"], fields["type"] = message.text("question"), "regular"
	choices, _ := message.get("options").([]string)
	options := make([]map[string]string, 0, len(choices))
	for _, text := range choices {
		options = append(options, map[string]string{"text": text})
	}
	fields["options"] = options
	if message.has("correctOptionIds") {
		fields["type"], fields["correct_option_ids"] = "quiz", message.get("correctOptionIds")
	}
	if message.has("anonymous") {
		fields["is_anonymous"] = message.flag("anonymous")
	}
	if message.has("multipleAnswers") {
		fields["allows_multiple_answers"] = message.flag("multipleAnswers")
	}
	if denied := authorize(); denied.status != 0 {
		return denied
	}
	var sent struct {
		telegramSent
		Poll struct {
			ID string `json:"id"`
		} `json:"poll"`
	}
	if failure := g.tg.call(ctx, token, "sendPoll", fields, nil, &sent); failure != nil {
		return failure.response("telegram")
	}
	result := telegramResult(sent.telegramSent)
	if sent.Poll.ID != "" {
		result.body.(map[string]any)["pollId"] = sent.Poll.ID
	}
	return result
}

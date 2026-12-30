package main

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

func (g *gateway) qqAction(ctx context.Context, worker workerIdentity, bot botRecord, action wireObject) apiResponse {
	cred, err := g.repo.credentials(bot.credentials)
	if err != nil {
		return rejected("Invalid QQ bot credentials", false).response("qq")
	}
	kind := action.text("action")
	if kind == "uploadMarkdownImage" {
		return g.uploadMarkdownImage(ctx, worker, cred, action)
	}
	query := make(url.Values)
	if cursor := action.text("cursor"); cursor != "" {
		query.Set("cursor", cursor)
	}
	if limit := action.number("limit"); limit > 0 {
		query.Set("limit", strconv.FormatInt(limit, 10))
	}
	suffix := ""
	if len(query) != 0 {
		suffix = "?" + query.Encode()
	}
	group := "/v2/groups/" + url.PathEscape(action.text("targetId"))
	member := url.PathEscape(action.text("memberId"))
	method, path, allowEmpty := http.MethodGet, "", false
	var body map[string]any
	switch kind {
	case "listMarkdownImages":
		path = "/v2/media-images" + suffix
	case "deleteMarkdownImage":
		method, path, allowEmpty = http.MethodDelete, "/v2/media-images/"+url.PathEscape(action.text("imageId"))+"/delete", true
	case "groupMembers":
		path = group + "/members" + suffix
	case "groupMember":
		path = group + "/members/" + member
	case "groupMuteStatus":
		path = group + "/restrict_chat_setting"
	case "groupJoinRequests":
		path = group + "/join_request_list" + suffix
	case "setGroupMute":
		until, op := action.text("until"), action.text("operation")
		if op != "del" {
			expiry, _ := time.Parse(time.RFC3339Nano, until)
			if d := time.Until(expiry); d <= 0 || d > 30*24*time.Hour {
				return actionFailed("Mute expiry must be within the next 30 days")
			}
		}
		method, path, allowEmpty = http.MethodPost, group+"/restrict_chat_setting", true
		body = map[string]any{"members": []map[string]any{{"member_openid": action.text("memberId"), "op": op, "mute_expire_at": until}}}
	case "decideGroupJoinRequest":
		method, path, allowEmpty = http.MethodPost, group+"/approval_join_request/"+member, true
		body = map[string]any{"op": action.text("decision"), "join_request_id": action.text("requestId")}
		if reason := action.text("reason"); reason != "" {
			body["reject_reason"] = reason
		}
	case "openChannelDm":
		method, path = http.MethodPost, "/users/@me/dms"
		body = map[string]any{"source_guild_id": action.text("targetId"), "recipient_id": action.text("userId")}
	case "deleteMessages":
		ids, _ := action.get("messageIds").([]string)
		if len(ids) != 1 {
			return rejected("QQ supports single-message recall", false).response("qq")
		}
		target := deliveryTarget{scene: action.text("scene"), conversation: action.text("targetId")}
		method, path, allowEmpty = http.MethodDelete, qqTargetBase(target)+"/messages/"+url.PathEscape(ids[0]), true
	default:
		return rejected("This action requires a Telegram bot", false).response("qq")
	}
	result, failure := g.qq.request(ctx, cred, method, path, body, false, qqTimeout, allowEmpty)
	if failure != nil {
		return failure.response("qq")
	}
	return actionResult(result.Raw)
}

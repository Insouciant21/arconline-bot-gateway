package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var qqReserved = []string{
	"msg_type", "content", "markdown", "media", "msg_id", "msg_seq", "event_id", "is_wakeup",
	"srv_send_msg", "suggest_prompt", "url", "file_data", "file_info", "file_type", "card", "input_notify", "image",
}

func allowedExtra(extra wireObject, reserved []string) map[string]any {
	body := make(map[string]any, len(extra))
	for _, field := range extra {
		if !oneOf(field.name, reserved...) {
			body[field.name] = field.value
		}
	}
	return body
}

func qqTargetBase(target deliveryTarget) string {
	prefix := "/v2/users/"
	switch target.scene {
	case "group":
		prefix = "/v2/groups/"
	case "channel":
		prefix = "/channels/"
	case "channelDm":
		prefix = "/dms/"
	}
	return prefix + url.PathEscape(target.conversation)
}

func qqResult(result qqResponse) apiResponse {
	body := map[string]any{"ok": true}
	if result.ID != "" {
		body["messageId"] = result.ID
	}
	if result.ExtInfo.RefIdx != "" {
		body["referenceId"] = result.ExtInfo.RefIdx
	}
	return successResult(body)
}

func (g *gateway) sendQQ(ctx context.Context, worker workerIdentity, bot botRecord, target deliveryTarget, message wireObject, authorize func() apiResponse) apiResponse {
	creds, err := g.repo.credentials(bot.credentials)
	if err != nil {
		return rejected("Invalid QQ bot credentials", false).response("qq")
	}
	base, channel := qqTargetBase(target), oneOf(target.scene, "channel", "channelDm")
	msgType := 0
	body := allowedExtra(message.object("extraBody"), qqReserved)
	send := func() apiResponse {
		if denied := authorize(); denied.status != 0 {
			return denied
		}
		if !channel {
			body["msg_type"] = msgType
		}
		if !message.flag("isWakeup") || target.replyTo != "" || target.eventID != "" {
			if target.replyTo != "" {
				body["msg_id"] = target.replyTo
			} else if target.eventID != "" {
				body["event_id"] = target.eventID
			}
			if !channel && target.seq > 0 {
				body["msg_seq"] = target.seq
			}
		}
		stopSend := timeStage(ctx, "send_message")
		result, failure := g.qq.sendPayload(ctx, creds, base+"/messages", body, msgType == 6)
		stopSend()
		if failure != nil {
			return failure.response("qq")
		}
		return qqResult(result)
	}
	switch message.text("type") {
	case "text":
		if message.text("format") == "markdown" {
			msgType = 2
			markdown := map[string]any{"content": message.text("text")}
			if message.flag("verifyImageResources") {
				markdown["force_verify_image_resource"] = true
			}
			body["markdown"] = markdown
		} else {
			body["content"] = message.text("text")
		}
		if target.scene == "c2c" {
			if prompts, ok := message.get("suggestPrompts").([]any); ok {
				options := make([]map[string]any, 0, len(prompts))
				for _, text := range prompts {
					options = append(options, map[string]any{"text": text})
				}
				body["suggest_prompt"] = options
			}
			if message.flag("isWakeup") && target.replyTo == "" && target.eventID == "" {
				body["is_wakeup"] = true
			}
		}
	case "typing":
		if target.scene != "c2c" {
			return rejected("Typing is available in QQ direct chats", false).response("qq")
		}
		msgType = 6
		duration := message.number("durationSeconds")
		if duration == 0 {
			duration = 10
		}
		body["input_notify"] = map[string]any{"input_type": 1, "input_second": duration}
	case "card":
		if channel {
			return rejected("Graphic cards are available in QQ direct and group chats", false).response("qq")
		}
		msgType = 8
		body["card"] = map[string]any{"type": "tuwen", "content": map[string]string{
			"title": message.text("title"), "description": message.text("description"),
			"url": message.text("url"), "pic_url": message.text("imageUrl"),
		}}
	case "stream":
		if target.scene != "c2c" || target.replyTo == "" || target.seq < 1 {
			return rejected("Streaming requires a QQ direct-chat message reply", false).response("qq")
		}
		if denied := authorize(); denied.status != 0 {
			return denied
		}
		body := map[string]any{"input_mode": "replace", "input_state": 1, "index": message.number("index"),
			"content_type": "markdown", "content_raw": message.text("text"), "msg_id": target.replyTo, "msg_seq": target.seq}
		if message.text("format") == "plain" {
			body["content_type"] = "text"
		}
		if message.flag("final") {
			body["input_state"] = 10
		}
		if target.streamID != "" {
			body["stream_msg_id"] = target.streamID
		}
		result, failure := g.qq.sendPayload(ctx, creds, base+"/stream_messages", body, false)
		if failure != nil {
			return failure.response("qq")
		}
		if target.streamID != "" && target.streamID != result.ID {
			return (&deliveryError{message: "QQ did not confirm the stream message ID", unknown: true, upstreamStatus: result.HTTPStatus}).response("qq")
		}
		return qqResult(result)
	case "mediaGroup":
		return rejected("Photo albums require a Telegram bot", false).response("qq")
	case "media":
		mediaType, media := message.text("mediaType"), message.object("media")
		if media.text("fileId") != "" || !oneOf(mediaType, "image", "video", "voice", "file") {
			return rejected("This media type or source is unavailable on QQ", false).response("qq")
		}
		if text := message.text("text"); text != "" {
			body["content"] = text
		}
		if channel {
			if mediaType != "image" {
				return rejected("QQ OpenAPI channel uploads accept images", false).response("qq")
			}
			image := media.text("url")
			if image == "" {
				if g.publicBase == "" {
					return rejected("A public gateway URL is required for QQ channel image uploads", false).response("qq")
				}
				source, err := g.media.open(worker.id, media.text("mediaId"))
				if err != nil {
					return deliveryFailed("Media not found or expired")
				}
				defer source.close()
				if !strings.HasPrefix(source.contentType, "image/") {
					return deliveryFailed("QQ channel media must be an image")
				}
				image = g.mediaURL(media.text("mediaId"))
			}
			body["image"] = image
			break
		}
		fileInfo, failure := g.qqMedia(ctx, worker, creds, base, message)
		if failure.status != 0 {
			if fallback := message.text("fallbackText"); fallback != "" {
				msgType, body = 0, map[string]any{"content": fallback}
				response := send()
				if response.status == http.StatusOK {
					response.body.(map[string]any)["fallbackUsed"] = true
				}
				return response
			}
			return failure
		}
		msgType = 7
		body["media"] = map[string]string{"file_info": fileInfo}
	default:
		return deliveryFailed("Invalid outbound message payload")
	}
	return send()
}

func qqMediaKind(mediaType string) int {
	switch mediaType {
	case "image":
		return 1
	case "video":
		return 2
	case "voice":
		return 3
	default:
		return qqFileType
	}
}

func (g *gateway) qqMedia(ctx context.Context, worker workerIdentity, creds qqCredentials, base string, message wireObject) (string, apiResponse) {
	media := message.object("media")
	name, fileType := message.text("fileName"), qqMediaKind(message.text("mediaType"))
	external, mediaID := media.text("url"), media.text("mediaId")
	noteFallback := func(stage string, failure *deliveryError) {
		reason := ""
		if failure.upstreamStatus > 0 {
			reason = fmt.Sprintf("HTTP %d", failure.upstreamStatus)
		} else if failure.platformCode != 0 {
			reason = strconv.FormatInt(failure.platformCode, 10)
		} else {
			reason = failure.message
		}
		contextSpan(ctx).update(func(r *requestRecord) { r.MediaFallback = stage + ": " + truncateUTF16(reason, 120) })
	}
	if external != "" && fileType == 1 {
		stop := timeStage(ctx, "direct_url")
		info, failure := g.qqDirectMedia(ctx, creds, base, fileType, name, "url", external)
		stop()
		if failure == nil {
			contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "direct_url" })
			return info, apiResponse{}
		}
		noteFallback("direct_url", failure)
		if failure.retryable || failure.upstreamStatus < 400 || failure.upstreamStatus >= 500 ||
			failure.upstreamStatus == http.StatusUnauthorized || failure.platformCode == qqTokenInvalid || failure.platformCode == 40093002 {
			return "", failure.response("qq")
		}
	}

	var source fileSource
	if external == "" {
		stop := timeStage(ctx, "open_media")
		var err error
		source, err = g.media.open(worker.id, mediaID)
		stop()
		if errors.Is(err, errMissingMedia) {
			return "", deliveryFailed("Media not found or expired")
		}
		if err != nil {
			return "", rejected("Could not open stored media", true).response("qq")
		}
		// Keep the authorized file readable if the cache expires or evicts it while queued.
		defer source.close()
		tagMediaInfo(ctx, source.size, source.contentType)
	}
	if external == "" && fileType != qqFileType && source.size <= 5<<20 {
		if g.publicBase != "" {
			stop := timeStage(ctx, "gateway_url")
			info, failure := g.qqDirectMedia(ctx, creds, base, fileType, firstText(name, source.name), "url", g.mediaURL(mediaID))
			stop()
			if failure == nil {
				contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "gateway_url" })
				return info, apiResponse{}
			}
			noteFallback("gateway_url", failure)
			if !failure.retryable && !oneOfQQTransportError(failure.platformCode) {
				return "", failure.response("qq")
			}
		}
		if source.size <= 1<<20 {
			stop := timeStage(ctx, "base64")
			data, err := io.ReadAll(io.NewSectionReader(source.file, 0, source.size))
			if err != nil || int64(len(data)) != source.size {
				stop()
				return "", rejected("Could not read complete media file", true).response("qq")
			}
			info, failure := g.qqDirectMedia(ctx, creds, base, fileType, qqFileName(name, source, false), "file_data", base64.StdEncoding.EncodeToString(data))
			stop()
			if failure == nil {
				contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "base64" })
				return info, apiResponse{}
			}
			noteFallback("base64", failure)
			if failure.platformCode != 850012 {
				return "", failure.response("qq")
			}
		}
	}

	stopWait := timeStage(ctx, "transfer_wait")
	select {
	case g.transfers <- struct{}{}:
		stopWait()
		defer func() { <-g.transfers }()
	case <-ctx.Done():
		stopWait()
		return "", rejected("QQ transfer did not start before its deadline", true).response("qq")
	}
	if external != "" {
		parsed, err := url.Parse(external)
		if err != nil {
			return "", deliveryFailed("Invalid media URL")
		}
		stopDownload := timeStage(ctx, "download_external")
		var failure *deliveryError
		source, failure = g.qq.download(ctx, parsed, g.media.dir)
		stopDownload()
		if failure != nil {
			return "", failure.response("qq")
		}
		defer source.close()
		tagMediaInfo(ctx, source.size, source.contentType)
	}
	if (fileType == 1 || fileType == 3) && source.size > 20<<20 || fileType == 2 && source.size > 30<<20 {
		fileType = qqFileType
	}
	chunkedName := qqFileName(name, source, external != "")
	stopUpload := timeStage(ctx, "chunked_upload")
	info, failure := g.qq.upload(ctx, creds, base, chunkedName, source, fileType)
	stopUpload()
	if failure != nil {
		return "", failure.response("qq")
	}
	contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "chunked" })
	return info, apiResponse{}
}

func oneOfQQTransportError(code int64) bool {
	switch code {
	case 40093007, 850026, 850027, 40093001, 850012:
		return true
	default:
		return false
	}
}

func (g *gateway) qqDirectMedia(ctx context.Context, creds qqCredentials, base string, fileType int, name, field, value string) (string, *deliveryError) {
	body := map[string]any{"file_type": fileType, field: value, "srv_send_msg": false}
	if name != "" {
		body["file_name"] = name
	}
	payload, failure := g.qq.post(ctx, creds, base+"/files", body, true, 30*time.Second)
	if failure == nil && payload.FileInfo == "" {
		failure = &deliveryError{message: "QQ file upload did not return file_info", retryable: true, traceID: payload.TraceID, upstreamStatus: payload.HTTPStatus}
	}
	return payload.FileInfo, failure
}

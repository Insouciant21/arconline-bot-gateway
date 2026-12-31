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
		var result qqResponse
		var failure *deliveryError
		enterSpan(ctx, "send_message", map[string]any{"qq.msg_type": msgType, "qq.scene": target.scene}, func(sctx context.Context, s *requestSpan) {
			result, failure = g.qq.sendPayload(sctx, creds, base+"/messages", body, msgType == 6)
			if s != nil && result.TraceID != "" {
				s.update(func(r *requestRecord) { r.PlatformTraceID = result.TraceID })
			}
		})
		stopSend()
		if msgType == 0 || msgType == 7 {
			if result.TraceID != "" {
				timingSpan(ctx).update(func(r *requestRecord) { r.PlatformTraceID = result.TraceID })
			}
		}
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
		sendFallback := func(failure apiResponse) apiResponse {
			if fallback := message.text("fallbackText"); fallback != "" {
				origMsgType, origBody := msgType, body
				msgType, body = 0, map[string]any{"content": fallback}
				response := send()
				msgType, body = origMsgType, origBody
				if response.status == http.StatusOK {
					response.body.(map[string]any)["fallbackUsed"] = true
				}
				return response
			}
			return failure
		}
		handle, cacheKey, fromCache, failure := g.resolveQQMedia(ctx, worker, creds, base, message, target.scene, false)
		if failure.status != 0 {
			return sendFallback(failure)
		}
		msgType = 7
		body["media"] = map[string]string{"file_info": handle.info}
		response := send()
		// Only an expired handle on a cached entry may trigger one re-upload and resend with the same msg_seq.
		// Never resend on timeouts/5xx (delivery unknown) to avoid duplicate messages.
		if fromCache && cacheKey != nil && response.status >= 400 && platformCodeFromResult(response) == qqFileInfoExpiredCode {
			g.evictQQFileInfo(*cacheKey)
			contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "cache_refresh" })
			timingSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "cache_refresh" })
			contextSpan(ctx).addEvent("cache.miss_stale", map[string]any{"code": qqFileInfoExpiredCode})
			freshHandle, _, _, refreshFailure := g.resolveQQMedia(ctx, worker, creds, base, message, target.scene, true)
			if refreshFailure.status != 0 {
				return sendFallback(refreshFailure)
			}
			body["media"] = map[string]string{"file_info": freshHandle.info}
			return send()
		}
		return response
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

type qqFileHandle struct {
	info string
	ttl  int64 // seconds; 0 means long-lived on QQ
}

// resolveQQMedia resolves a media message to a cached or fresh file_info handle.
// When forceFresh is true, it bypasses the cache read (used after QQ reports 304080 handle expiry).
func (g *gateway) resolveQQMedia(ctx context.Context, worker workerIdentity, creds qqCredentials, base string, message wireObject, scene string, forceFresh bool) (qqFileHandle, *qqMediaCacheKey, bool, apiResponse) {
	media := message.object("media")
	if media.text("mediaId") == "" || media.text("url") != "" || (scene != "c2c" && scene != "group") {
		handle, failure := g.qqMediaUncached(ctx, worker, creds, base, message)
		return handle, nil, false, failure
	}

	fileType := qqMediaKind(message.text("mediaType"))
	name := message.text("fileName")
	mediaID := media.text("mediaId")
	stop := timeStage(ctx, "open_media")
	source, err := g.media.open(worker.id, mediaID)
	stop()
	if errors.Is(err, errMissingMedia) {
		return qqFileHandle{}, nil, false, deliveryFailed("Media not found or expired")
	}
	if err != nil {
		return qqFileHandle{}, nil, false, rejected("Could not open stored media", true).response("qq")
	}
	defer source.close()
	tagMediaInfo(ctx, source.size, source.contentType)

	if (fileType == 1 || fileType == 3) && source.size > 20<<20 || fileType == 2 && source.size > 30<<20 {
		fileType = qqFileType
	}
	key := qqMediaCacheKey{appID: creds.AppID, scene: scene, fileType: fileType, size: source.size}
	stopHash := timeStage(ctx, "hash_media")
	digest, hashErr := mediaMD5(source)
	stopHash()
	if hashErr != nil {
		return qqFileHandle{}, nil, false, rejected("Could not hash complete media file", true).response("qq")
	}
	key.md5 = digest
	cacheKey := key

	result := g.mediaInFlight.getOrUpload(ctx, key.string(), func() mediaUploadResult {
		if !forceFresh {
			if cached, ok := g.cachedQQFileInfo(key); ok {
				return mediaUploadResult{handle: qqFileHandle{info: cached, ttl: 86400}, fromCache: true}
			}
		}
		handle, failure := g.qqMediaLocalUncached(ctx, creds, base, message, source, fileType, name, mediaID)
		if failure.status != 0 {
			return mediaUploadResult{failure: failure}
		}
		g.storeQQFileInfo(key, handle.info, handle.ttl)
		return mediaUploadResult{handle: handle}
	})
	if result.failure.status != 0 {
		return qqFileHandle{}, nil, false, result.failure
	}
	if result.fromCache {
		contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = "cache" })
		timingSpan(ctx).update(func(r *requestRecord) {
			r.MediaPath = "cache"
			if r.Attributes == nil {
				r.Attributes = map[string]any{}
			}
			r.Attributes["cache.hit"] = true
			r.Attributes["media.path"] = "cache"
		})
		contextSpan(ctx).addEvent("cache.hit", map[string]any{"kind": "file_info"})
	}
	return result.handle, &cacheKey, result.fromCache, apiResponse{}
}

func noteMediaFallback(ctx context.Context, stage string, failure *deliveryError) {
	reason := ""
	if failure.upstreamStatus > 0 {
		reason = fmt.Sprintf("HTTP %d", failure.upstreamStatus)
	} else if failure.platformCode != 0 {
		reason = strconv.FormatInt(failure.platformCode, 10)
	} else {
		reason = failure.message
	}
	msg := stage + ": " + truncateUTF16(reason, 120)
	contextSpan(ctx).update(func(r *requestRecord) {
		r.MediaFallback = msg
		if r.Attributes == nil {
			r.Attributes = map[string]any{}
		}
		r.Attributes["media.fallback"] = stage
	})
	timingSpan(ctx).update(func(r *requestRecord) {
		r.MediaFallback = msg
		if r.Attributes == nil {
			r.Attributes = map[string]any{}
		}
		r.Attributes["media.fallback"] = stage
	})
	contextSpan(ctx).addEvent("media.fallback", map[string]any{"stage": stage, "reason": truncateUTF16(reason, 120)})
}

func (g *gateway) acquireTransfer(ctx context.Context) (func(), bool) {
	stopWait := timeStage(ctx, "transfer_wait")
	select {
	case g.transfers <- struct{}{}:
		stopWait()
		return func() { <-g.transfers }, true
	case <-ctx.Done():
		stopWait()
		return nil, false
	}
}

func (g *gateway) qqMediaLocalUncached(ctx context.Context, creds qqCredentials, base string, message wireObject, source fileSource, fileType int, name, mediaID string) (qqFileHandle, apiResponse) {
	if fileType != qqFileType && source.size <= 5<<20 {
		if g.publicBase != "" {
			stop := timeStage(ctx, "gateway_url")
			var handle qqFileHandle
			var failure *deliveryError
			enterSpan(ctx, "gateway_url", map[string]any{"qq.file_type": fileType}, func(sctx context.Context, _ *requestSpan) {
				handle, failure = g.qqDirectMedia(sctx, creds, base, fileType, firstText(name, source.name), "url", g.mediaURL(mediaID))
			})
			stop()
			if failure == nil {
				setMediaPath(ctx, "gateway_url")
				return handle, apiResponse{}
			}
			noteMediaFallback(ctx, "gateway_url", failure)
			if !failure.retryable && !oneOfQQTransportError(failure.platformCode) {
				return qqFileHandle{}, failure.response("qq")
			}
		}
		if source.size <= 1<<20 {
			stop := timeStage(ctx, "base64")
			data, err := io.ReadAll(io.NewSectionReader(source.file, 0, source.size))
			if err != nil || int64(len(data)) != source.size {
				stop()
				return qqFileHandle{}, rejected("Could not read complete media file", true).response("qq")
			}
			var handle qqFileHandle
			var failure *deliveryError
			enterSpan(ctx, "base64", map[string]any{"qq.file_type": fileType, "media.bytes": source.size}, func(sctx context.Context, _ *requestSpan) {
				handle, failure = g.qqDirectMedia(sctx, creds, base, fileType, qqFileName(name, source, false), "file_data", base64.StdEncoding.EncodeToString(data))
			})
			stop()
			if failure == nil {
				setMediaPath(ctx, "base64")
				return handle, apiResponse{}
			}
			noteMediaFallback(ctx, "base64", failure)
			if failure.platformCode != 850012 {
				return qqFileHandle{}, failure.response("qq")
			}
		}
	}

	release, ok := g.acquireTransfer(ctx)
	if !ok {
		return qqFileHandle{}, rejected("QQ transfer did not start before its deadline", true).response("qq")
	}
	defer release()
	chunkedName := qqFileName(name, source, false)
	stopUpload := timeStage(ctx, "chunked_upload")
	var failure *deliveryError
	var info string
	var ttl int64
	enterSpan(ctx, "chunked_upload", map[string]any{"file.type": fileType, "media.bytes": source.size}, func(sctx context.Context, _ *requestSpan) {
		info, ttl, failure = g.qq.uploadWithTTL(sctx, creds, base, chunkedName, source, fileType)
	})
	stopUpload()
	if failure != nil {
		return qqFileHandle{}, failure.response("qq")
	}
	setMediaPath(ctx, "chunked")
	return qqFileHandle{info: info, ttl: ttl}, apiResponse{}
}

func (g *gateway) qqMediaUncached(ctx context.Context, worker workerIdentity, creds qqCredentials, base string, message wireObject) (qqFileHandle, apiResponse) {
	media := message.object("media")
	name, fileType := message.text("fileName"), qqMediaKind(message.text("mediaType"))
	external := media.text("url")
	if external != "" && fileType == 1 {
		stop := timeStage(ctx, "direct_url")
		var handle qqFileHandle
		var failure *deliveryError
		enterSpan(ctx, "direct_url", map[string]any{"qq.file_type": fileType}, func(sctx context.Context, _ *requestSpan) {
			handle, failure = g.qqDirectMedia(sctx, creds, base, fileType, name, "url", external)
		})
		stop()
		if failure == nil {
			setMediaPath(ctx, "direct_url")
			return handle, apiResponse{}
		}
		noteMediaFallback(ctx, "direct_url", failure)
		if failure.retryable || failure.upstreamStatus < 400 || failure.upstreamStatus >= 500 ||
			failure.upstreamStatus == http.StatusUnauthorized || failure.platformCode == qqTokenInvalid || failure.platformCode == 40093002 {
			return qqFileHandle{}, failure.response("qq")
		}
	}

	release, ok := g.acquireTransfer(ctx)
	if !ok {
		return qqFileHandle{}, rejected("QQ transfer did not start before its deadline", true).response("qq")
	}
	defer release()
	if external != "" {
		parsed, err := url.Parse(external)
		if err != nil {
			return qqFileHandle{}, deliveryFailed("Invalid media URL")
		}
		stopDownload := timeStage(ctx, "download_external")
		var failure *deliveryError
		var source fileSource
		enterSpan(ctx, "download_external", map[string]any{}, func(sctx context.Context, _ *requestSpan) {
			source, failure = g.qq.download(sctx, parsed, g.media.dir)
		})
		stopDownload()
		if failure != nil {
			return qqFileHandle{}, failure.response("qq")
		}
		defer source.close()
		tagMediaInfo(ctx, source.size, source.contentType)
		if (fileType == 1 || fileType == 3) && source.size > 20<<20 || fileType == 2 && source.size > 30<<20 {
			fileType = qqFileType
		}
		chunkedName := qqFileName(name, source, true)
		var upFailure *deliveryError
		stopUpload := timeStage(ctx, "chunked_upload")
		var info string
		var ttl int64
		enterSpan(ctx, "chunked_upload", map[string]any{"file.type": fileType, "media.bytes": source.size}, func(sctx context.Context, _ *requestSpan) {
			info, ttl, upFailure = g.qq.uploadWithTTL(sctx, creds, base, chunkedName, source, fileType)
		})
		stopUpload()
		if upFailure != nil {
			return qqFileHandle{}, upFailure.response("qq")
		}
		setMediaPath(ctx, "chunked")
		return qqFileHandle{info: info, ttl: ttl}, apiResponse{}
	}
	// Unreachable for external URLs (all return above), kept for completeness.
	return qqFileHandle{}, deliveryFailed("Invalid media URL")
}

func oneOfQQTransportError(code int64) bool {
	switch code {
	case 40093007, 850026, 850027, 40093001, 850012:
		return true
	default:
		return false
	}
}

func (g *gateway) qqDirectMedia(ctx context.Context, creds qqCredentials, base string, fileType int, name, field, value string) (qqFileHandle, *deliveryError) {
	body := map[string]any{"file_type": fileType, field: value, "srv_send_msg": false}
	if name != "" {
		body["file_name"] = name
	}
	payload, failure := g.qq.post(ctx, creds, base+"/files", body, true, 30*time.Second)
	if failure == nil && payload.FileInfo == "" {
		failure = &deliveryError{message: "QQ file upload did not return file_info", retryable: true, traceID: payload.TraceID, upstreamStatus: payload.HTTPStatus}
	}
	return qqFileHandle{info: payload.FileInfo, ttl: payload.TTLSeconds()}, failure
}

func platformCodeFromResult(result apiResponse) int64 {
	if data, ok := result.body.(map[string]any); ok {
		switch code := data["platformCode"].(type) {
		case int64:
			return code
		case int:
			return int64(code)
		case float64:
			return int64(code)
		}
	}
	return 0
}

func setMediaPath(ctx context.Context, path string) {
	contextSpan(ctx).update(func(r *requestRecord) { r.MediaPath = path })
	timingSpan(ctx).update(func(r *requestRecord) {
		r.MediaPath = path
		if r.Attributes == nil {
			r.Attributes = map[string]any{}
		}
		r.Attributes["media.path"] = path
	})
}

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
)

func inboundTooLarge(limit int64) apiResponse {
	return errorResult(413, "MEDIA_TOO_LARGE", fmt.Sprintf("Attachment exceeds %d MiB", limit>>20))
}

func (g *gateway) openQQInbound(ctx context.Context, _ botRecord, reference string) (*http.Response, apiResponse) {
	target := qqAttachmentURL(reference)
	if target == nil {
		return nil, errorResult(403, "FORBIDDEN", "Attachment download is not authorized")
	}
	resp, failure := g.qq.fetchPublicMedia(ctx, target)
	if failure != nil {
		return nil, failure.response("qq")
	}
	return resp, apiResponse{}
}

func (g *gateway) downloadInbound(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
	body, failure := readWireBody(w, r)
	if failure.status != 0 {
		failure.write(w)
		return
	}
	token, valid := verifyReplyToken(g.signingKey, body.text("replyToken"))
	if !valid {
		fail(w, 401, "INVALID_REPLY_TOKEN", "Invalid or expired replyToken")
		return
	}
	fileID := body.text("fileId")
	adapter := g.platforms[token.Platform]
	ctx := r.Context()
	grant, err := g.repo.grant(ctx, token.BotID, worker.id)
	if err != nil || token.WorkerID != worker.id || adapter.openFile == nil ||
		fileID == "" || !oneOf(fileID, token.FileIDs...) || !grant.enabled || grant.inboundMode == "disabled" ||
		!oneOf(token.Scene, grant.allowedScenes...) {
		fail(w, 403, "FORBIDDEN", "Attachment download is not authorized")
		return
	}
	bot, err := g.repo.bot(ctx, token.BotID)
	if err != nil || !bot.enabled || bot.platform != token.Platform {
		fail(w, 404, "BOT_UNAVAILABLE", "Target bot is unavailable")
		return
	}
	tagRequest(ctx, bot.id, worker.id, bot.platform, token.Scene)
	linkTrace(ctx, token.TraceID, token.ParentSpanID)
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "getFile", alertInstance: bot.createdAt})
	observed := &observedResponse{ResponseWriter: w, span: span}
	w = observed
	upstreamStatus := 0
	defer func() { span.finishWithStatus(upstreamStatus, observed.status >= 400) }()
	ctx, cancel := context.WithTimeout(ctx, adapter.fileTimeout)
	defer cancel()
	reference := fileID
	if adapter.signedFileURLs {
		reference = token.AttachmentURLs[fileID]
		stopWait := timeStage(ctx, "transfer_wait")
		select {
		case g.transfers <- struct{}{}:
			stopWait()
			defer func() { <-g.transfers }()
		default:
			stopWait()
			rejected("QQ media transfers are busy", true).response(bot.platform).write(w)
			return
		}
	}
	stopOpen := timeStage(ctx, "open_file")
	resp, failure := adapter.openFile(ctx, bot, reference)
	stopOpen()
	if failure.status != 0 {
		upstreamStatus = failure.upstreamStatus
		failure.write(w)
		return
	}
	defer resp.Body.Close()
	upstreamStatus = resp.StatusCode
	g.serveInboundAttachment(w, span, resp, adapter.fileLimit, bot.platform)
}

func (g *gateway) serveInboundAttachment(w http.ResponseWriter, span *requestSpan, resp *http.Response, limit int64, platform string) {
	size := resp.ContentLength
	if size > limit {
		inboundTooLarge(limit).write(w)
		return
	}
	var reader io.Reader = resp.Body
	if size < 0 {
		// Verify chunked downloads before committing the response status.
		unavailable := func() { rejected("Could not stage attachment download", true).response(platform).write(w) }
		tmp, err := os.CreateTemp(g.media.dir, "inbound-")
		if err != nil {
			unavailable()
			return
		}
		defer os.Remove(tmp.Name())
		defer tmp.Close()
		size, err = pipeMedia(tmp, reader, limit)
		if errors.Is(err, errMediaTooLarge) {
			inboundTooLarge(limit).write(w)
			return
		}
		if err != nil {
			unavailable()
			return
		}
		reader = io.NewSectionReader(tmp, 0, size)
	}
	span.update(func(record *requestRecord) {
		record.MediaBytes, record.MediaType = size, "application/octet-stream"
	})
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", "attachment")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if _, err := io.CopyN(w, reader, size); err != nil {
		span.update(func(record *requestRecord) { record.Outcome, record.Code = "error", "MEDIA_STREAM_FAILED" })
	}
}

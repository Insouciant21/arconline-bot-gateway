package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
)

func (g *gateway) downloadTelegram(w http.ResponseWriter, r *http.Request, worker workerIdentity) {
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
	grant, err := g.repo.grant(r.Context(), token.BotID, worker.id)
	if err != nil || token.WorkerID != worker.id || token.Platform != "telegram" ||
		fileID == "" || !oneOf(fileID, token.FileIDs...) || !grant.enabled || grant.inboundMode == "disabled" ||
		!oneOf(token.Scene, grant.allowedScenes...) {
		fail(w, 403, "FORBIDDEN", "Attachment download is not authorized")
		return
	}
	bot, err := g.repo.bot(r.Context(), token.BotID)
	if err != nil || !bot.enabled || bot.platform != "telegram" {
		fail(w, 404, "BOT_UNAVAILABLE", "Target bot is unavailable")
		return
	}
	tagRequest(r.Context(), bot.id, worker.id, bot.platform, token.Scene)
	tagTrace(r.Context(), token.TraceID)
	ctx, span := g.beginSpan(r.Context(), requestRecord{Kind: "platform", Operation: "getFile", alertInstance: bot.createdAt})
	observed := &observedResponse{ResponseWriter: w, span: span}
	w = observed
	upstreamStatus := 0
	defer func() { span.finishWithStatus(upstreamStatus, observed.status >= 400) }()
	cred, valid := g.repo.telegramCredentials(bot)
	if !valid {
		rejected("Invalid Telegram bot credentials", false).response("telegram").write(w)
		return
	}
	ctx, cancel := context.WithTimeout(ctx, telegramTimeout)
	defer cancel()
	var file struct {
		Path string `json:"file_path"`
		Size int64  `json:"file_size"`
	}
	if problem := g.tg.call(ctx, cred.BotToken, "getFile", map[string]any{"file_id": fileID}, nil, &file); problem != nil {
		upstreamStatus = problem.upstreamStatus
		problem.response("telegram").write(w)
		return
	}
	tooLarge := func() { fail(w, 413, "MEDIA_TOO_LARGE", "Telegram attachment exceeds 20 MiB") }
	if file.Size > telegramFileMax {
		tooLarge()
		return
	}
	parts := strings.Split(file.Path, "/")
	for i, part := range parts {
		if oneOf(part, "", ".", "..") || strings.Contains(part, "\\") || strings.IndexFunc(part, func(r rune) bool { return r < 32 }) >= 0 {
			rejected("Telegram did not return a downloadable file path", false).response("telegram").write(w)
			return
		}
		parts[i] = url.PathEscape(part)
	}
	endpoint := g.tg.base + "/file/bot" + cred.BotToken + "/" + strings.Join(parts, "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	unavailable := func() { rejected("Telegram file download failed", false).response("telegram").write(w) }
	if err != nil {
		unavailable()
		return
	}
	resp, err := g.tg.api.Do(req)
	if err != nil {
		unavailable()
		return
	}
	defer resp.Body.Close()
	upstreamStatus = resp.StatusCode
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Range") != "" {
		unavailable()
		return
	}
	size := resp.ContentLength
	if size > telegramFileMax {
		tooLarge()
		return
	}
	var reader io.Reader = resp.Body
	if size < 0 {
		// Verify chunked downloads before committing the response status.
		tmp, err := os.CreateTemp(g.media.dir, "telegram-inbound-")
		if err != nil {
			unavailable()
			return
		}
		defer os.Remove(tmp.Name())
		defer tmp.Close()
		size, err = pipeMedia(tmp, reader, telegramFileMax)
		if errors.Is(err, errMediaTooLarge) {
			tooLarge()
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
	_, _ = io.CopyN(w, reader, size)
}

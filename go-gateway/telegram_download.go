package main

import (
	"context"
	"net/http"
	"net/url"
	"strings"
)

func (g *gateway) openTelegramInbound(ctx context.Context, bot botRecord, fileID string) (*http.Response, apiResponse) {
	cred, valid := g.repo.telegramCredentials(bot)
	if !valid {
		return nil, rejected("Invalid Telegram bot credentials", false).response("telegram")
	}
	var file struct {
		Path string `json:"file_path"`
		Size int64  `json:"file_size"`
	}
	if problem := g.tg.call(ctx, cred.BotToken, "getFile", map[string]any{"file_id": fileID}, nil, &file); problem != nil {
		return nil, problem.response("telegram")
	}
	if file.Size > telegramFileMax {
		return nil, inboundTooLarge(telegramFileMax)
	}
	parts := strings.Split(file.Path, "/")
	for i, part := range parts {
		if oneOf(part, "", ".", "..") || strings.Contains(part, "\\") || strings.IndexFunc(part, func(r rune) bool { return r < 32 }) >= 0 {
			return nil, rejected("Telegram did not return a downloadable file path", false).response("telegram")
		}
		parts[i] = url.PathEscape(part)
	}
	endpoint := g.tg.base + "/file/bot" + cred.BotToken + "/" + strings.Join(parts, "/")
	unavailable := rejected("Telegram file download failed", false)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, unavailable.response("telegram")
	}
	resp, err := g.tg.api.Do(req)
	if err != nil {
		return nil, unavailable.response("telegram")
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Range") != "" {
		resp.Body.Close()
		unavailable.upstreamStatus = resp.StatusCode
		return nil, unavailable.response("telegram")
	}
	return resp, apiResponse{}
}

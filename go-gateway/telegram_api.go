package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	telegramAPIBase  = "https://api.telegram.org"
	telegramTimeout  = 30 * time.Second
	telegramPhotoMax = 10 << 20
	telegramMediaMax = 50 << 20
	telegramFileMax  = 20 << 20
)

var (
	telegramTokenPattern  = regexp.MustCompile(`^[0-9]+:[A-Za-z0-9_-]{20,}$`)
	telegramSecretPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,256}$`)
	telegramHandle        = regexp.MustCompile(`^@[A-Za-z0-9_]{3,32}$`)
	telegramNumericID     = regexp.MustCompile(`^-?[1-9][0-9]*$`)
)

type telegramCredentials struct {
	BotToken      string   `json:"botToken"`
	WebhookSecret string   `json:"webhookSecret"`
	BotUsername   string   `json:"botUsername,omitempty"`
	BotUsernames  []string `json:"botUsernames,omitempty"`
}

func (r *repository) telegramCredentials(bot botRecord) (telegramCredentials, bool) {
	var cred telegramCredentials
	plain, err := r.decrypt(bot.credentials)
	valid := err == nil && json.Unmarshal(plain, &cred) == nil && telegramTokenPattern.MatchString(cred.BotToken)
	return cred, valid
}

type telegramClient struct {
	api    *http.Client
	base   string
	mu     sync.Mutex
	scenes map[int64]string
}

func newTelegramClient(api *http.Client) *telegramClient {
	return &telegramClient{api: api, base: telegramAPIBase, scenes: make(map[int64]string)}
}

type multipartAttachment struct {
	field, name string
	source      fileSource
}

func telegramMultipart(fields map[string]any, files []multipartAttachment) (io.Reader, int64, string, error) {
	var header bytes.Buffer
	writer := multipart.NewWriter(&header)
	var parts []io.Reader
	var length int64
	escape := strings.NewReplacer("\r", "%0D", "\n", "%0A", "\"", "%22", "\\", "%5C")
	for name, value := range fields {
		if value == nil {
			continue
		}
		text, ok := value.(string)
		if !ok {
			data, err := json.Marshal(value)
			if err != nil {
				return nil, 0, "", err
			}
			text = string(data)
		}
		if err := writer.WriteField(name, text); err != nil {
			return nil, 0, "", err
		}
	}
	for _, file := range files {
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"; filename="%s"`, escape.Replace(file.field), escape.Replace(file.name)))
		h.Set("Content-Type", file.source.contentType)
		if _, err := writer.CreatePart(h); err != nil {
			return nil, 0, "", err
		}
		length += int64(header.Len()) + file.source.size
		parts = append(parts, bytes.NewReader(bytes.Clone(header.Bytes())), io.NewSectionReader(file.source.file, 0, file.source.size))
		header.Reset()
	}
	if err := writer.Close(); err != nil {
		return nil, 0, "", err
	}
	length += int64(header.Len())
	return io.MultiReader(append(parts, bytes.NewReader(header.Bytes()))...), length, writer.FormDataContentType(), nil
}

func (t *telegramClient) call(ctx context.Context, token, method string, fields map[string]any, files []multipartAttachment, result any) *deliveryError {
	var reader io.Reader
	var length int64
	contentType := "application/json; charset=utf-8"
	var err error
	if len(files) == 0 {
		var data []byte
		data, err = json.Marshal(fields)
		reader, length = bytes.NewReader(data), int64(len(data))
	} else {
		reader, length, contentType, err = telegramMultipart(fields, files)
	}
	if err != nil {
		return rejected("Could not encode Telegram "+method+" payload", false)
	}
	ctx, cancel := context.WithTimeout(ctx, telegramTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.base+"/bot"+token+"/"+method, reader)
	if err != nil {
		return rejected("Could not prepare Telegram "+method+" request", false)
	}
	req.Header.Set("Content-Type", contentType)
	req.ContentLength = length
	stopCall := timeStage(ctx, "tg_"+method)
	resp, err := t.api.Do(req)
	stopCall()
	if err != nil {
		return &deliveryError{message: "Telegram " + method + " network/timeout error (delivery state unknown)", unknown: true}
	}
	defer resp.Body.Close()
	contextSpan(ctx).update(func(r *requestRecord) { r.HTTPStatus = intPtrOrNil(resp.StatusCode) })
	var payload struct {
		OK          *bool           `json:"ok"`
		Result      json.RawMessage `json:"result"`
		Description string          `json:"description"`
		Code        int             `json:"error_code"`
		Parameters  struct {
			RetryAfter int64 `json:"retry_after"`
			MigrateTo  int64 `json:"migrate_to_chat_id"`
		} `json:"parameters"`
	}
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, (1<<20)+1))
	valid := readErr == nil && len(raw) <= 1<<20 && json.Unmarshal(raw, &payload) == nil && payload.OK != nil
	okStatus := resp.StatusCode >= 200 && resp.StatusCode < 300
	if okStatus && valid && *payload.OK {
		if result == nil || len(payload.Result) != 0 && json.Unmarshal(payload.Result, result) == nil {
			return nil
		}
		return &deliveryError{message: "Telegram " + method + " returned an invalid result", unknown: true, upstreamStatus: resp.StatusCode}
	}
	status := resp.StatusCode
	if valid && payload.Code != 0 {
		status = payload.Code
	}
	description := payload.Description
	if !valid || description == "" {
		description = "unknown error"
	}
	// Errors from upstream may contain URLs. Never reflect the bot token.
	description = truncateUTF16(strings.ReplaceAll(description, token, "[redacted]"), 500)
	if status == 429 || resp.StatusCode == 429 {
		return &deliveryError{message: "Telegram " + method + " rate limited (429): " + description,
			upstreamStatus: resp.StatusCode, platformCode: 429, retryable: true, retryAfter: max(1, payload.Parameters.RetryAfter)}
	}
	if !valid || status >= 500 || resp.StatusCode >= 500 || (okStatus && (*payload.OK || status < 400)) || status < 400 {
		return &deliveryError{message: fmt.Sprintf("Telegram %s failed (%d): %s", method, resp.StatusCode, description),
			upstreamStatus: resp.StatusCode, platformCode: int64(status), unknown: true}
	}
	return &deliveryError{message: fmt.Sprintf("Telegram %s failed (%d): %s", method, status, description),
		upstreamStatus: resp.StatusCode, platformCode: int64(status), migrateTo: payload.Parameters.MigrateTo}
}

type telegramChat struct {
	ID             int64  `json:"id"`
	Type           string `json:"type"`
	Title          string `json:"title"`
	Username       string `json:"username"`
	DirectMessages bool   `json:"is_direct_messages"`
}

func (c telegramChat) scene() string {
	if c.DirectMessages {
		return ""
	}
	switch c.Type {
	case "private":
		return "c2c"
	case "group", "supergroup":
		return "group"
	case "channel":
		return "channel"
	}
	return ""
}

func (t *telegramClient) rememberScene(id int64, scene string) {
	if id >= -1_000_000_000_000 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.scenes) >= 1024 {
		for oldID := range t.scenes {
			delete(t.scenes, oldID)
			break
		}
	}
	t.scenes[id] = scene
}

func (g *gateway) resolveTelegramTarget(ctx context.Context, bot botRecord, scene, target string) (string, apiResponse) {
	invalid := func() (string, apiResponse) {
		return "", rejected("Telegram chat does not match the requested scene", false).response("telegram")
	}
	id, err := strconv.ParseInt(target, 10, 64)
	if err == nil && telegramNumericID.MatchString(target) && id > -(1<<53) && id < 1<<53 {
		switch {
		case scene == "c2c" && id > 0 || scene == "group" && id < 0 && id >= -999_999_999_999:
			return target, apiResponse{}
		case id >= -1_000_000_000_000 || scene == "c2c":
			return invalid()
		}
		g.tg.mu.Lock()
		known := g.tg.scenes[id]
		g.tg.mu.Unlock()
		if known != "" {
			if known != scene {
				return invalid()
			}
			return target, apiResponse{}
		}
	} else if !telegramHandle.MatchString(target) {
		return "", rejected("Telegram chat ID must be numeric or an @username", false).response("telegram")
	}
	cred, valid := g.repo.telegramCredentials(bot)
	if !valid {
		return "", rejected("Invalid Telegram bot credentials", false).response("telegram")
	}
	var chat telegramChat
	if failure := g.tg.call(ctx, cred.BotToken, "getChat", map[string]any{"chat_id": target}, nil, &chat); failure != nil {
		if failure.unknown {
			failure = &deliveryError{message: "Chat lookup failed before delivery", retryable: true, upstreamStatus: failure.upstreamStatus}
		}
		return "", failure.response("telegram")
	}
	if chat.scene() != scene || chat.ID == 0 || chat.ID <= -(1<<53) || chat.ID >= 1<<53 {
		return invalid()
	}
	g.tg.rememberScene(chat.ID, scene)
	return strconv.FormatInt(chat.ID, 10), apiResponse{}
}

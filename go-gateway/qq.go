package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	qqAPI              = "https://api.bot.qq.com"
	qqTokenURL         = "https://bots.qq.com/app/getAppAccessToken"
	qqTimeout          = 30 * time.Second
	qqTokenInvalid     = 40011027
	maxQQResponseBytes = 1 << 20
	qqFileType         = 4
)

type qqClient struct {
	api, public *http.Client
	tokens      sync.Map // app ID -> *qqTokenEntry
}

type qqTokenEntry struct {
	mu            sync.Mutex
	token, secret string
	expires       time.Time
}

type qqResponse struct {
	Code       json.RawMessage `json:"code"`
	ErrCode    json.RawMessage `json:"err_code"`
	TraceID    string          `json:"trace_id"`
	ID         string          `json:"id"`
	FileInfo   string          `json:"file_info"`
	UploadID   string          `json:"upload_id"`
	BlockSize  json.RawMessage `json:"block_size"`
	Parts      []qqPart        `json:"parts"`
	UploadConf struct {
		Concurrency json.RawMessage `json:"concurrency"`
		Delay       json.RawMessage `json:"retry_delay"`
		Timeout     json.RawMessage `json:"retry_timeout"`
	} `json:"upload_config"`
	ExtInfo struct {
		RefIdx string `json:"ref_idx"`
	} `json:"ext_info"`
}

func (q *qqClient) accessToken(ctx context.Context, creds qqCredentials, invalidToken string) (string, error) {
	value, _ := q.tokens.LoadOrStore(creds.AppID, &qqTokenEntry{})
	entry := value.(*qqTokenEntry)
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.token != invalidToken && entry.secret == creds.ClientSecret && time.Until(entry.expires) > time.Minute {
		return entry.token, nil
	}
	if entry.token == invalidToken {
		entry.expires = time.Time{}
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	body, _ := json.Marshal(creds)
	var payload struct {
		Token   string          `json:"access_token"`
		Expires json.RawMessage `json:"expires_in"`
	}
	status, _, err := q.postJSON(ctx, qqTokenURL, "", body, &payload)
	if err != nil || status != http.StatusOK || payload.Token == "" {
		return "", fmt.Errorf("QQ access token request failed (HTTP %d)", status)
	}
	seconds := positiveQQInt(payload.Expires, 7200)
	entry.token, entry.secret = payload.Token, creds.ClientSecret
	entry.expires = time.Now().Add(time.Duration(min(seconds, 86400)) * time.Second)
	return entry.token, nil
}

func (q *qqClient) postJSON(ctx context.Context, endpoint, token string, body []byte, payload any) (int, http.Header, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	if token != "" {
		req.Header.Set("Authorization", "QQBot "+token)
	}
	res, err := q.api.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxQQResponseBytes+1))
	if err != nil {
		return res.StatusCode, res.Header, err
	}
	data = bytes.TrimSpace(data)
	if len(data) == 0 || len(data) > maxQQResponseBytes || data[0] != '{' {
		return res.StatusCode, res.Header, fmt.Errorf("invalid QQ response body")
	}
	return res.StatusCode, res.Header, json.Unmarshal(data, payload)
}

func (q *qqClient) post(ctx context.Context, creds qqCredentials, path string, body map[string]any, upload bool, timeout time.Duration) (qqResponse, *deliveryError) {
	data, err := json.Marshal(body)
	if err != nil {
		return qqResponse{}, rejected("Could not encode QQ request", false)
	}
	var invalidToken string
	for attempt := 0; ; attempt++ {
		token, err := q.accessToken(ctx, creds, invalidToken)
		if err != nil {
			return qqResponse{}, rejected(err.Error(), true)
		}
		var payload qqResponse
		deadline, cancel := context.WithTimeout(ctx, timeout)
		status, headers, err := q.postJSON(deadline, qqAPI+path, token, data, &payload)
		cancel()
		code := qqInt(payload.ErrCode)
		if payload.ErrCode == nil {
			code = qqInt(payload.Code)
		}
		traceID := payload.TraceID
		if traceID == "" {
			traceID = headers.Get("X-Tps-Trace-Id")
		}
		if status == http.StatusUnauthorized || code == qqTokenInvalid {
			if attempt == 0 {
				invalidToken = token
				continue
			}
			return payload, &deliveryError{message: "QQ authentication failed", platformCode: code, traceID: traceID}
		}
		if status == http.StatusTooManyRequests {
			return payload, &deliveryError{
				message: "QQ rate limit exceeded", retryable: true, platformCode: code, traceID: traceID,
				retryAfter: positiveQQInt(json.RawMessage(headers.Get("Retry-After")), 5),
			}
		}
		success := status >= 200 && status < 300
		if status == 0 || status >= 500 || (status >= 300 && status < 400) || status == 201 || status == 202 ||
			(success && err != nil) || (code >= 50_000_000 && code <= 59_999_999) {
			message := "QQ delivery could not be confirmed"
			if upload {
				message = "QQ media upload did not complete"
			}
			return payload, &deliveryError{
				message: message, unknown: !upload, retryable: upload, platformCode: code, traceID: traceID,
			}
		}
		if !success || code != 0 {
			retryable := upload && (code == 40093001 || code == 850027 || code == 850012)
			return payload, &deliveryError{
				message:   fmt.Sprintf("QQ OpenAPI %s rejected the request (HTTP %d)", path[strings.LastIndex(path, "/")+1:], status),
				retryable: retryable, platformCode: code, traceID: traceID,
			}
		}
		payload.TraceID = traceID
		return payload, nil
	}
}

func (q *qqClient) send(ctx context.Context, creds qqCredentials, base, fileInfo, text string) (qqResponse, *deliveryError) {
	body := map[string]any{"msg_type": 7, "media": map[string]string{"file_info": fileInfo}}
	if text != "" {
		body["content"] = text
	}
	result, failure := q.post(ctx, creds, base+"/messages", body, false, qqTimeout)
	if failure == nil && result.ID == "" {
		failure = &deliveryError{message: "QQ message response did not include a message ID", unknown: true, traceID: result.TraceID}
	}
	return result, failure
}

func qqInt(raw json.RawMessage) int64 {
	n, _ := strconv.ParseFloat(strings.TrimSpace(strings.Trim(string(raw), "\"")), 64)
	if math.IsNaN(n) || math.IsInf(n, 0) || n < -1<<53 || n > 1<<53 {
		return 0
	}
	return int64(n)
}

func positiveQQInt(raw json.RawMessage, fallback int64) int64 {
	if n := qqInt(raw); n > 0 {
		return n
	}
	return fallback
}

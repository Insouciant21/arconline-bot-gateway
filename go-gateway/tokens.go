package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

type replyToken struct {
	Version          int               `json:"v"`
	SessionID        string            `json:"sessionId"`
	BotID            string            `json:"botId"`
	Platform         string            `json:"platform"`
	WorkerID         string            `json:"workerId"`
	Scene            string            `json:"scene"`
	ConversationID   string            `json:"conversationId"`
	SenderID         string            `json:"senderId"`
	ReplyTo          string            `json:"replyToMessageId"`
	EventID          string            `json:"platformEventId,omitempty"`
	PrivateReplyUser string            `json:"privateReplyUserId,omitempty"`
	FileIDs          []string          `json:"fileIds,omitempty"`
	AttachmentURLs   map[string]string `json:"attachmentUrls,omitempty"`
	CanReply         *bool             `json:"canReply,omitempty"`
	ExpiresAt        int64             `json:"exp"`
	MaxMessages      int               `json:"maxMessages"`
	TraceID          string            `json:"traceId,omitempty"`
	ParentSpanID     string            `json:"parentSpanId,omitempty"`
	ThreadID         int64             `json:"threadId,omitempty"`
}

type mediaToken struct {
	MediaID   string `json:"mediaId"`
	ExpiresAt int64  `json:"exp"`
}

var (
	requestIDPattern = regexp.MustCompile("^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
	signedMediaID    = regexp.MustCompile("^med_[a-f0-9]{32}$")
)

func signToken(key, domain string, value any) string {
	data, _ := json.Marshal(value)
	encoded := base64.RawURLEncoding.EncodeToString(data)
	return encoded + "." + tokenMAC(key, domain, encoded)
}

func tokenMAC(key, domain, encoded string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(domain + ":" + encoded))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func verifyToken(key, domain, token string, result any) bool {
	encoded, signature, ok := strings.Cut(token, ".")
	if !ok || encoded == "" || !hmac.Equal([]byte(signature), []byte(tokenMAC(key, domain, encoded))) {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(encoded)
	return err == nil && json.Unmarshal(decoded, result) == nil
}

func verifyReplyToken(key, token string) (replyToken, bool) {
	var p replyToken
	raw, found := strings.CutPrefix(token, "rpl_")
	if !found || !verifyToken(key, "reply", raw, &p) ||
		p.Version != 1 || p.SessionID == "" || p.BotID == "" || p.WorkerID == "" ||
		p.ConversationID == "" || p.SenderID == "" || p.ReplyTo == "" || !platformScene(p.Platform, p.Scene) ||
		p.MaxMessages < 1 || p.MaxMessages > (1<<53)-1 || p.ExpiresAt <= time.Now().UnixMilli() ||
		p.ThreadID < 0 || p.ThreadID > (1<<53)-1 || (p.CanReply != nil && *p.CanReply) ||
		(p.TraceID != "" && !requestIDPattern.MatchString(p.TraceID)) || (p.ParentSpanID != "" && !requestIDPattern.MatchString(p.ParentSpanID)) {
		return replyToken{}, false
	}
	for _, fileID := range p.FileIDs {
		if fileID == "" {
			return replyToken{}, false
		}
	}
	return p, true
}

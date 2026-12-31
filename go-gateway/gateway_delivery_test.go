package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestQQReplyReplayRespectsQuotaAndGrant(t *testing.T) {
	mock := &qqCacheMock{}
	g, bot, worker := setupQQCacheGateway(t, mock)
	const bearer = "test-reply-worker-token"
	hash := sha256.Sum256([]byte(bearer))
	if _, err := g.repo.db.Exec(`UPDATE workers SET api_token_hash = ? WHERE id = ?`, hex.EncodeToString(hash[:]), worker.id); err != nil {
		t.Fatal(err)
	}
	reply := newReplyToken(bot, worker.id, 2)
	reply.SenderID, reply.ReplyTo = reply.ConversationID, "source-message"
	token := "rpl_" + signToken(g.signingKey, "reply", reply)
	handler := g.routes()
	postReply := func(key, text string, status int, code string) *httptest.ResponseRecorder {
		t.Helper()
		body := mustJSON(map[string]any{
			"replyToken": token,
			"message":    map[string]string{"type": "text", "text": text},
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/replies", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, req)
		if res.Code != status || code != "" && decodeResponseMap(t, res)["code"] != code {
			t.Fatalf("reply %q got %d %s, want %d %s", text, res.Code, res.Body.String(), status, code)
		}
		return res
	}

	first := postReply("first", "one", http.StatusOK, "")
	replay := postReply("first", "one", http.StatusOK, "")
	if !bytes.Equal(first.Body.Bytes(), replay.Body.Bytes()) {
		t.Fatalf("replay changed the delivered result: %s", replay.Body.String())
	}
	postReply("first", "changed", http.StatusConflict, "IDEMPOTENCY_CONFLICT")
	postReply("second", "two", http.StatusOK, "")
	postReply("third", "three", http.StatusTooManyRequests, "REPLY_LIMIT_EXCEEDED")
	if _, err := g.repo.db.Exec(`UPDATE grants SET enabled = 0 WHERE bot_id = ? AND worker_id = ?`, bot.id, worker.id); err != nil {
		t.Fatal(err)
	}
	postReply("first", "one", http.StatusForbidden, "GRANT_REVOKED")

	mock.mu.Lock()
	defer mock.mu.Unlock()
	if len(mock.msgBodies) != 2 {
		t.Fatalf("got %d QQ sends, want two", len(mock.msgBodies))
	}
	for i, want := range []string{"one", "two"} {
		var sent struct {
			Seq     int    `json:"msg_seq"`
			Content string `json:"content"`
		}
		if err := json.Unmarshal(mock.msgBodies[i], &sent); err != nil {
			t.Fatal(err)
		}
		if sent.Seq != i+1 || sent.Content != want {
			t.Fatalf("QQ send %d: got %+v, want sequence %d and content %q", i, sent, i+1, want)
		}
	}
}

func TestTelegramTopicWebhookRepliesWithAlbum(t *testing.T) {
	t.Setenv("ALLOW_PRIVATE_WORKER_URLS", "true")
	var workerCalls, albumCalls atomic.Int32
	workerURL := traceTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		workerCalls.Add(1)
		var body struct {
			Event struct {
				Conversation struct {
					ThreadID int64 `json:"threadId"`
				} `json:"conversation"`
			} `json:"event"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Event.Conversation.ThreadID != 42 {
			t.Errorf("Worker did not receive Telegram topic 42: %+v (%v)", body, err)
		}
		writeJSON(w, http.StatusOK, json.RawMessage(`{"action":"reply","messages":[{
			"type":"mediaGroup","text":"album","media":[
				{"mediaType":"image","url":"https://example.com/first.png"},
				{"mediaType":"image","url":"https://example.com/second.png"}
			]
		}]}`))
	}))
	telegram := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/sendMediaGroup") {
			t.Errorf("expected Telegram sendMediaGroup, got %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		albumCalls.Add(1)
		var body struct {
			ChatID  string `json:"chat_id"`
			Thread  int64  `json:"message_thread_id"`
			ReplyTo struct {
				MessageID int64 `json:"message_id"`
			} `json:"reply_parameters"`
			Media []struct {
				Type    string `json:"type"`
				URL     string `json:"media"`
				Caption string `json:"caption"`
			} `json:"media"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode Telegram album: %v", err)
		} else if body.ChatID != "-1009" || body.Thread != 42 || body.ReplyTo.MessageID != 9 || len(body.Media) != 2 ||
			body.Media[0].Type != "photo" || body.Media[0].URL != "https://example.com/first.png" || body.Media[0].Caption != "album" ||
			body.Media[1].Type != "photo" || body.Media[1].URL != "https://example.com/second.png" || body.Media[1].Caption != "" {
			t.Errorf("unexpected Telegram album: %+v", body)
		}
		writeJSON(w, http.StatusOK, json.RawMessage(`{"ok":true,"result":[{"message_id":101},{"message_id":102}]}`))
	}))
	t.Cleanup(telegram.Close)
	repo, err := openRepository(":memory:", "test-master-key-telegram-topic")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = repo.db.Close() })
	g := newGatewayService(repo, nil, newQQClient())
	g.tg.api, g.tg.base = telegram.Client(), telegram.URL
	t.Cleanup(g.tasks.workers.Wait)
	bot := seedTestBot(t, g, "tg-topic", "telegram", `{"botToken":"123:fake_telegram_bot_token","webhookSecret":"test-webhook-secret"}`, true)
	now := time.Now().UTC().Format(apiTimeLayout)
	if _, err := repo.db.Exec(`INSERT INTO workers(id, name, endpoint_url, signing_secret_enc, api_token_hash, created_at, updated_at)
		VALUES ('w-topic', 'topic worker', ?, ?, 'test-token-hash', ?, ?)`, workerURL, repo.encrypt([]byte("test-signing-secret")), now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(`INSERT INTO grants(bot_id, worker_id, inbound_mode, allowed_scenes_json, created_at, updated_at)
		VALUES (?, 'w-topic', 'default', '["group"]', ?, ?)`, bot.id, now, now); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/webhooks/telegram/"+bot.id, strings.NewReader(`{
		"update_id":1,"message":{"message_id":9,"message_thread_id":42,"is_topic_message":true,
		"chat":{"id":-1009,"type":"supergroup"},"from":{"id":123},"text":"hello"}
	}`))
	req.Header.Set("X-Telegram-Bot-Api-Secret-Token", "test-webhook-secret")
	res := httptest.NewRecorder()
	g.routes().ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("Telegram webhook got %d: %s", res.Code, res.Body.String())
	}
	g.tasks.workers.Wait()
	if workerCalls.Load() != 1 || albumCalls.Load() != 1 {
		t.Fatalf("expected one Worker call and one Telegram album, got %d and %d", workerCalls.Load(), albumCalls.Load())
	}
}

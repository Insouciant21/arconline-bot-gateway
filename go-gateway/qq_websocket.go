package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type qqSocketService struct {
	cred qqCredentials
	stop context.CancelFunc
	done chan struct{}
}

func (r *repository) bots(ctx context.Context) ([]botRecord, error) {
	return queryBots(ctx, r.db)
}

func (g *gateway) refreshSockets() {
	select {
	case g.socketsChanged <- struct{}{}:
	default:
	}
}

func (g *gateway) runQQSockets(ctx context.Context) {
	var group sync.WaitGroup
	defer group.Wait()
	running := make(map[string]qqSocketService)
	for ctx.Err() == nil {
		bots, err := g.repo.bots(ctx)
		if err == nil {
			configured := make(map[string]qqCredentials)
			for _, bot := range bots {
				if bot.enabled && bot.platform == "qq" {
					if cred, err := g.repo.credentials(bot.credentials); err == nil && cred.UseWebSocket {
						configured[bot.id] = cred
					}
				}
			}
			for id, socket := range running {
				cred, enabled := configured[id]
				if !enabled || cred.AppID != socket.cred.AppID || cred.ClientSecret != socket.cred.ClientSecret || cred.WebSocketIntents != socket.cred.WebSocketIntents {
					socket.stop()
					<-socket.done
					delete(running, id)
					g.socketStatus(id, "", "")
				}
			}
			for id, cred := range configured {
				if _, exists := running[id]; exists {
					continue
				}
				socketCtx, stop := context.WithCancel(ctx)
				socket := qqSocketService{cred: cred, stop: stop, done: make(chan struct{})}
				running[id] = socket
				g.socketStatus(id, "connecting", "")
				group.Go(func() {
					defer close(socket.done)
					g.keepQQSocket(socketCtx, id, cred)
				})
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-g.socketsChanged:
		}
	}
}

type qqSocketSession struct {
	id, user string
	seq      *int64
}

func (g *gateway) keepQQSocket(ctx context.Context, id string, cred qqCredentials) {
	var session qqSocketSession
	var failures int
	var invalidToken string
	for ctx.Err() == nil {
		ready, token, err := g.connectQQSocket(ctx, id, cred, &session, invalidToken)
		if ctx.Err() != nil {
			return
		}
		if ready {
			failures = 0
		}
		code := websocket.CloseStatus(err)
		monitorCode := "QQ_WS_CONNECT_FAILED"
		if code >= 0 {
			monitorCode = fmt.Sprintf("QQ_WS_CLOSE_%d", code)
		}
		g.recordSocketState(ctx, id, monitorCode, "error")
		if code == 4914 || code == 4915 {
			g.socketStatus(id, "stopped", monitorCode)
			return
		}
		g.socketStatus(id, "reconnecting", monitorCode)
		invalidToken = ""
		if code == 4004 || code == 4006 || code == 4007 || code >= 4900 && code <= 4913 {
			session = qqSocketSession{}
			invalidToken = token
		}
		delay := time.Duration(1<<min(failures, 6))*time.Second + time.Duration(rand.IntN(500))*time.Millisecond
		if code == 4008 {
			delay = time.Minute
		}
		failures++
		timer := time.NewTimer(min(delay, time.Minute))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (g *gateway) connectQQSocket(ctx context.Context, id string, cred qqCredentials, session *qqSocketSession, invalidToken string) (bool, string, error) {
	result, problem := g.qq.request(ctx, cred, http.MethodGet, "/gateway", nil, false, qqTimeout, false)
	if problem != nil {
		return false, "", errors.New(problem.message)
	}
	var endpoint struct {
		URL string `json:"url"`
	}
	_ = json.Unmarshal(result.Raw, &endpoint)
	u, err := url.Parse(endpoint.URL)
	if err != nil || u.Scheme != "wss" || u.User != nil || u.Port() != "" || !oneOf(u.Hostname(), "api.bot.qq.com", "api.sgroup.qq.com") {
		return false, "", errors.New("QQ returned an invalid WebSocket gateway")
	}
	token, err := g.qq.accessToken(ctx, cred, invalidToken)
	if err != nil {
		return false, "", err
	}
	dial, cancel := context.WithTimeout(ctx, 20*time.Second)
	conn, _, err := websocket.Dial(dial, u.String(), &websocket.DialOptions{HTTPClient: g.qq.api})
	cancel()
	if err != nil {
		return false, token, err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(webhookBodyMax)
	ready, err := g.readQQSocket(ctx, conn, id, cred, session, token)
	return ready, token, err
}

type qqSocketFrame struct {
	payload wireObject
	err     error
}

func (g *gateway) readQQSocket(ctx context.Context, conn *websocket.Conn, botID string, cred qqCredentials, session *qqSocketSession, token string) (bool, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	frames := make(chan qqSocketFrame)
	go func() {
		for ctx.Err() == nil {
			kind, raw, err := conn.Read(ctx)
			if err == nil && kind != websocket.MessageText {
				continue
			}
			var payload any
			if err == nil {
				payload, err = decodeWire(raw)
			}
			select {
			case frames <- qqSocketFrame{payload: wireRecord(payload), err: err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	send := func(op int, data any) error {
		raw, _ := json.Marshal(map[string]any{"op": op, "d": data})
		deadline, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		return conn.Write(deadline, websocket.MessageText, raw)
	}
	hello := time.NewTimer(20 * time.Second)
	defer hello.Stop()
	ticker := time.NewTicker(time.Hour)
	ticker.Stop()
	defer ticker.Stop()
	waiting, ready, identified := false, false, false
	for {
		select {
		case <-ctx.Done():
			return ready, ctx.Err()
		case <-hello.C:
			return ready, errors.New("QQ WebSocket handshake timed out")
		case <-ticker.C:
			if waiting {
				return ready, errors.New("QQ WebSocket heartbeat not acknowledged")
			}
			if err := send(1, session.seq); err != nil {
				return ready, err
			}
			waiting = true
		case frame := <-frames:
			if frame.err != nil {
				return ready, frame.err
			}
			data := frame.payload.object("d")
			op, valid := safeInteger(frame.payload.get("op"))
			if !valid {
				return ready, errors.New("Invalid QQ WebSocket frame")
			}
			switch op {
			case 10:
				interval, valid := safeInteger(data.get("heartbeat_interval"))
				if identified || !valid || interval < 1000 || interval > 180000 {
					return ready, errors.New("Invalid QQ WebSocket hello")
				}
				identified = true
				ticker.Reset(time.Duration(interval) * time.Millisecond)
				var err error
				if session.id != "" && session.seq != nil {
					err = send(6, map[string]any{"token": "QQBot " + token, "session_id": session.id, "seq": session.seq})
				} else {
					intents := cred.WebSocketIntents
					if intents == 0 {
						intents = 1 << 30
					}
					err = send(2, map[string]any{"token": "QQBot " + token, "intents": intents, "shard": []int{0, 1}})
				}
				if err != nil {
					return ready, err
				}
			case 0:
				switch frame.payload.text("t") {
				case "READY":
					session.id, session.user = data.text("session_id"), data.object("user").text("id")
					fallthrough
				case "RESUMED":
					ready = true
					hello.Stop()
					g.recordSocketState(ctx, botID, "QQ_WS_"+frame.payload.text("t"), "ok")
					g.socketStatus(botID, "connected", "")
				default:
					if session.id != "" {
						if err := g.acceptQQSocketEvent(ctx, botID, cred, frame.payload, session.user); err != nil {
							return ready, err
						}
					}
				}
				if seq, ok := safeInteger(frame.payload.get("s")); ok {
					session.seq = &seq
				}
			case 1:
				if err := send(1, session.seq); err != nil {
					return ready, err
				}
			case 7:
				return ready, errors.New("QQ requested WebSocket reconnection")
			case 9:
				*session = qqSocketSession{}
				return ready, errors.New("QQ rejected the WebSocket session")
			case 11:
				waiting = false
			}
		}
	}
}

func (g *gateway) acceptQQSocketEvent(ctx context.Context, botID string, cred qqCredentials, frame wireObject, user string) error {
	bot, err := g.repo.bot(ctx, botID)
	if err != nil || !bot.enabled {
		return err
	}
	current, err := g.repo.credentials(bot.credentials)
	if err != nil || !current.UseWebSocket || current.AppID != cred.AppID || current.ClientSecret != cred.ClientSecret || current.WebSocketIntents != cred.WebSocketIntents {
		return err
	}
	if event := g.qqInbound(current, frame, user); event != nil {
		ctx, span := g.beginSpan(ctx, requestRecord{Kind: "incoming", Operation: "QQ WebSocket event", BotID: botID, Platform: "qq", Scene: event.scene, AttachmentCount: len(event.attachments)})
		code, accepted := g.acceptInbound(ctx, bot, event)
		tagCode(ctx, code, "")
		if !accepted {
			span.finish(503)
			return errors.New("QQ WebSocket event was not accepted")
		}
		if code == "WEBHOOK_DUPLICATE" {
			tagCode(ctx, code, "skipped")
		}
		span.finish(0)
	}
	return nil
}

func (g *gateway) recordSocketState(ctx context.Context, botID, code, outcome string) {
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "incoming", Operation: "QQ WebSocket connection", BotID: botID, Platform: "qq"})
	tagCode(ctx, code, outcome)
	span.finish(0)
}

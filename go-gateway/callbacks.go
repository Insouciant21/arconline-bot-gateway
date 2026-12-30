package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
	"time"
)

func (r *repository) callbackRoute(ctx context.Context, botID string, target deliveryTarget, token string) (workerID, data string, err error) {
	err = r.db.QueryRowContext(ctx, `SELECT worker_id, data FROM callback_routes
		WHERE token = ? AND bot_id = ? AND scene = ? AND conversation_id = ? AND expires_at > ?
		AND (message_id = ? OR (message_id IS NULL AND thread_id IS ?))`,
		token, botID, target.scene, target.conversation, time.Now().UnixMilli(), target.replyTo, callbackThread(target.thread)).
		Scan(&workerID, &data)
	return workerID, data, err
}

func callbackThread(thread int64) any {
	if thread <= 1 {
		return nil
	}
	return thread
}

func wireArray(raw any) []any {
	items, _ := raw.([]any)
	return items
}

func wireRecord(raw any) wireObject {
	object, _ := raw.(wireObject)
	return object
}

func (r *repository) bindButtons(ctx context.Context, extra wireObject, bot botRecord, workerID string, target deliveryTarget, editedID string) (wireObject, error) {
	markupKey := "reply_markup"
	if bot.platform == "qq" {
		markupKey = "keyboard"
	}
	markup := extra.object(markupKey)
	if markup == nil {
		return extra, nil
	}
	raw, err := markup.MarshalJSON()
	if err != nil {
		return nil, err
	}
	clone, err := decodeWire(raw)
	if err != nil {
		return nil, err
	}
	markup = wireRecord(clone)
	type binding struct{ token, data string }
	var bindings []binding
	bind := func(button wireObject, field string) error {
		data, valid := button.get(field).(string)
		if !valid {
			return nil
		}
		if bot.platform == "telegram" && (len(data) < 1 || len(data) > 64) {
			return errors.New("Telegram callback_data must be 1–64 bytes")
		}
		var random [18]byte
		if _, err := rand.Read(random[:]); err != nil {
			return err
		}
		token := "gwcb_" + base64.RawURLEncoding.EncodeToString(random[:])
		bindings = append(bindings, binding{token, data})
		button.set(field, token)
		return nil
	}
	if bot.platform == "telegram" {
		for _, row := range wireArray(markup.get("inline_keyboard")) {
			for _, rawButton := range wireArray(row) {
				if err := bind(wireRecord(rawButton), "callback_data"); err != nil {
					return nil, err
				}
			}
		}
	} else {
		for _, row := range wireArray(markup.object("content").get("rows")) {
			for _, rawButton := range wireArray(wireRecord(row).get("buttons")) {
				action := wireRecord(rawButton).object("action")
				if action.number("type") == 1 {
					if err := bind(action, "data"); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	if len(bindings) == 0 {
		return extra, nil
	}
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	expiry := time.Now().Add(7 * 24 * time.Hour).UnixMilli()
	var messageID any
	if editedID != "" {
		messageID = editedID
	}
	for _, item := range bindings {
		_, err := tx.ExecContext(ctx, `INSERT INTO callback_routes
			(token, bot_id, worker_id, scene, conversation_id, thread_id, message_id, data, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, item.token, bot.id, workerID, target.scene, target.conversation,
			callbackThread(target.thread), messageID, item.data, expiry)
		if err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	extra = append(wireObject(nil), extra...)
	extra.set(markupKey, markup)
	return extra, nil
}

func isBoundCallback(token string) bool { return strings.HasPrefix(token, "gwcb_") }

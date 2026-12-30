package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"time"
)

type workerAlertDeliveryKey struct {
	workerID, botID, pairedAt string
	outageAt                  time.Time
	target                    workerAlertTarget
}

type workerAlertDelivery struct {
	firingSent bool
	finished   bool
	retryAt    time.Time
}

func (g *gateway) runWorkerAlerts(ctx context.Context) {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	var deliveries map[workerAlertDeliveryKey]workerAlertDelivery
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			deliveries = g.flushWorkerAlerts(ctx, time.Now(), deliveries)
		}
	}
}

func (g *gateway) flushWorkerAlerts(ctx context.Context, now time.Time, previous map[workerAlertDeliveryKey]workerAlertDelivery) map[workerAlertDeliveryKey]workerAlertDelivery {
	checks := make(map[string]workerHealth)
	g.health.mu.RLock()
	for id, check := range g.health.workers {
		if check.status.State == "unreachable" || len(previous) > 0 && !check.outageAt.IsZero() {
			checks[id] = check
		}
	}
	g.health.mu.RUnlock()
	if len(checks) == 0 {
		return nil
	}
	grants, err := queryRecords(ctx, g.repo.db, "SELECT "+workerAlertGrantColumns+` FROM worker_alert_grants
		WHERE enabled = 1 AND allow_proactive = 1 AND bot_id IN (SELECT id FROM bots WHERE enabled = 1)
		ORDER BY bot_id`, scanWorkerAlertGrant)
	if err != nil {
		return previous
	}
	next := make(map[workerAlertDeliveryKey]workerAlertDelivery, len(previous))
	attempts := 0
	for workerID, check := range checks {
		firing := check.status.State == "unreachable"
		for _, grant := range grants {
			key := workerAlertDeliveryKey{workerID, grant.botID, grant.createdAt, check.outageAt, grant.workerAlertTarget}
			delivery := previous[key]
			if !firing && (!delivery.firingSent || delivery.finished) {
				continue
			}
			needsDelivery := !delivery.finished && firing != delivery.firingSent
			if needsDelivery && attempts < 8 && !now.Before(delivery.retryAt) && ctx.Err() == nil {
				attempts++
				result := g.sendWorkerAlert(ctx, key, check, firing)
				switch {
				case result.status/100 == 2:
					delivery = workerAlertDelivery{firingSent: firing, finished: !firing}
				case result.status == http.StatusConflict:
					// The next tick will read the current grant and Bot credentials.
				case result.retryable:
					body, _ := result.body.(map[string]any)
					after, _ := body["retryAfter"].(int64)
					delivery.retryAt = time.Now().Add(time.Duration(min(max(after, 60), 86400)) * time.Second)
				default:
					// A send with an unknown result may have reached the chat.
					delivery.finished = true
				}
			}
			if delivery != (workerAlertDelivery{}) && (firing || !delivery.finished) {
				next[key] = delivery
			}
		}
	}
	return next
}

func (g *gateway) sendWorkerAlert(ctx context.Context, key workerAlertDeliveryKey, check workerHealth, firing bool) (result apiResponse) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	bot, err := g.repo.bot(ctx, key.botID)
	if errors.Is(err, sql.ErrNoRows) || err == nil && !bot.enabled {
		return errorResult(http.StatusConflict, "ALERT_GRANT_CHANGED", "Notification bot is no longer enabled")
	}
	if err != nil {
		return rejected("Could not load notification bot", true).response("")
	}
	operation := "workerHealthAlert (recovered)"
	worker := fmt.Sprintf("%s（%s）", truncateUTF16(check.name, 100), key.workerID)
	message := "【网关告警】" + worker + "巡检已恢复"
	if firing {
		operation = "workerHealthAlert (firing)"
		message = fmt.Sprintf("【网关告警】%s连续 %d 次巡检失败（%s）", worker, workerHealthFailureThreshold, check.status.Code)
	}
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: operation, BotID: bot.id,
		WorkerID: workerAlertID, Platform: bot.platform, Scene: key.target.Scene, MessageCount: 1, alertInstance: bot.createdAt})
	defer func() { span.finishPlatform(result) }()
	adapter := g.platforms[bot.platform]
	if adapter.send == nil {
		return rejected("Unsupported delivery platform", false).response(bot.platform)
	}
	conversation, failure := g.resolveTarget(ctx, bot, key.target.Scene, key.target.TargetID)
	if failure.status != 0 {
		return failure
	}
	authorize := func() apiResponse {
		var allowed bool
		err := g.repo.db.QueryRowContext(ctx, `SELECT EXISTS (
			SELECT 1 FROM worker_alert_grants AS a JOIN bots AS b ON b.id = a.bot_id
			WHERE a.bot_id = ? AND a.enabled = 1 AND a.allow_proactive = 1 AND a.created_at = ?
			AND a.scene = ? AND a.target_id = ? AND b.enabled = 1 AND b.created_at = ? AND b.credentials_enc = ?)`,
			bot.id, key.pairedAt, key.target.Scene, key.target.TargetID, bot.createdAt, bot.credentials).Scan(&allowed)
		if err != nil {
			return rejected("Could not recheck notification grant", true).response(bot.platform)
		}
		g.health.mu.RLock()
		current := g.health.workers[key.workerID]
		g.health.mu.RUnlock()
		if !allowed || current.outageAt != key.outageAt || (current.status.State == "unreachable") != firing {
			return errorResult(http.StatusConflict, "ALERT_GRANT_CHANGED", "Notification grant or worker health changed before delivery")
		}
		return apiResponse{}
	}
	target := deliveryTarget{scene: key.target.Scene, conversation: conversation}
	payload := wireObject{property("type", "text"), property("text", message)}
	return adapter.send(ctx, workerIdentity{id: workerAlertID}, bot, target, payload, authorize)
}

package main

import (
	"context"
	"net/http"
	"time"
)

type platformAdapter struct {
	webhook        func(http.ResponseWriter, *http.Request, botRecord) (int, any, *inboundEvent)
	send           func(context.Context, workerIdentity, botRecord, deliveryTarget, wireObject, func() apiResponse) apiResponse
	action         func(context.Context, workerIdentity, botRecord, wireObject) apiResponse
	resolveTarget  func(context.Context, botRecord, string, string) (string, apiResponse)
	credentials    func(wireObject, botRecord) (any, error)
	sync           func(http.ResponseWriter, *http.Request, botRecord)
	planText       func(wireObject) []string
	openFile       func(context.Context, botRecord, string) (*http.Response, apiResponse)
	fileLimit      int64
	fileTimeout    time.Duration
	signedFileURLs bool
}

func (g *gateway) registerPlatforms() {
	g.platforms = map[string]platformAdapter{
		"qq": {
			webhook: g.readQQWebhook, send: g.sendQQ, action: g.qqAction, credentials: g.qqBotCredentials,
			openFile: g.openQQInbound, fileLimit: maxExternalMedia, fileTimeout: time.Minute, signedFileURLs: true, sync: g.syncQQPanels,
		},
		"telegram": {
			webhook: g.readTelegramWebhook, send: g.sendTelegram, action: g.telegramAction, credentials: g.telegramBotCredentials,
			resolveTarget: g.resolveTelegramTarget, sync: g.syncTelegramBot, planText: planTelegramText,
			openFile: g.openTelegramInbound, fileLimit: telegramFileMax, fileTimeout: telegramTimeout,
		},
	}
}

func (g *gateway) resolveTarget(ctx context.Context, bot botRecord, scene, target string) (string, apiResponse) {
	if resolve := g.platforms[bot.platform].resolveTarget; resolve != nil {
		return resolve(ctx, bot, scene, target)
	}
	return target, apiResponse{}
}

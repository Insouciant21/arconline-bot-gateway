package main

import (
	"context"
	"strconv"
	"strings"
	"time"
)

const unknownCommand = "未识别的指令。发送 /help 查看当前机器人可用的命令。"

type inboundCommand struct {
	Name         string   `json:"name"`
	Args         []string `json:"args"`
	RawArgs      string   `json:"rawArgs"`
	MatchedRoute string   `json:"matchedRoute"`
}

func makeCommand(name, args, trigger string) *inboundCommand {
	words := strings.Fields(args)
	if words == nil {
		words = []string{}
	}
	return &inboundCommand{Name: name, Args: words, RawArgs: args, MatchedRoute: trigger}
}

func (g *gateway) routeInbound(ctx context.Context, bot botRecord, event inboundEvent) {
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "routing", Operation: firstText(event.kind, "message.created"), BotID: bot.id, Platform: bot.platform, Scene: event.scene})
	defer span.finish(0)
	table, err := g.routingTable(ctx, bot.id)
	if err != nil {
		tagCode(ctx, "ROUTE_DATABASE_FAILURE", "error")
		return
	}
	if event.kind != "" && event.kind != "message.created" {
		worker := g.boundEventRecipient(ctx, table, bot, &event)
		if worker.id != "" {
			if bot.platform == "telegram" && event.kind == "message.edited" {
				head, rest := splitToken(event.text)
				if rest != "" && editedStartHead.MatchString(head) {
					event.text = head
					event.raw = redactTelegramText(redactTelegramText(event.raw, "text", "entities"), "caption", "caption_entities")
				}
			}
			tagCode(ctx, "ROUTE_EVENT", "")
			g.dispatchInbound(ctx, table, bot, worker, event, nil)
		} else {
			tagCode(ctx, "ROUTE_NO_WORKER", "skipped")
		}
		return
	}
	decision := matchMessageRoute(table, bot, event.scene, event.text)
	tagCode(ctx, decision.code, decision.outcome)
	if decision.code == "ROUTE_ALERT_BIND" {
		g.confirmWorkerAlertCode(ctx, bot, event)
	} else if decision.worker.id != "" {
		g.dispatchInbound(ctx, table, bot, decision.worker, event, decision.command)
	} else if decision.reply != "" {
		g.directReply(ctx, bot, event, decision.reply, decision.rich)
	}
}

type messageRouteDecision struct {
	code, outcome, reply string
	rich                 *helpRenderings
	worker               workerRecord
	command              *inboundCommand
}

func matchMessageRoute(table routeTable, bot botRecord, scene, text string) messageRouteDecision {
	head, rest := splitToken(text)
	head = strings.ToLower(head)
	if head == workerAlertBindCommand && workerAlertScene(scene) {
		return messageRouteDecision{code: "ROUTE_ALERT_BIND", reply: "确认当前会话用于网关告警配对。"}
	}
	routes, fallback, _ := table.sceneRoutes(scene)
	if bot.platform == "telegram" && startHead.MatchString(head) && rest != "" {
		if worker := table.startOwner(scene, rest); worker.id != "" {
			return messageRouteDecision{code: "ROUTE_START_LINK", worker: worker, command: makeCommand("start", rest, "/start")}
		}
	}
	if oneOf(head, "/help", "help", "/start") || bot.platform == "telegram" && strings.HasPrefix(head, "/start@") {
		plain, rich := botHelpRenderings(table, bot, scene, routes, fallback)
		return messageRouteDecision{code: "ROUTE_BOT_HELP", reply: plain, rich: rich}
	}
	for _, route := range routes {
		if route.Trigger != head {
			continue
		}
		worker := table.workers[route.WorkerID]
		if route.Kind == "alias" {
			return messageRouteDecision{code: "ROUTE_ALIAS", worker: worker, command: makeCommand(*route.CommandName, rest, route.Trigger)}
		}
		sub, args := splitToken(rest)
		name := commandToken(sub)
		if oneOf(name, "", "help") {
			plain, rich := workerHelpRenderings(worker, routes, scene)
			return messageRouteDecision{code: "ROUTE_WORKER_HELP", reply: plain, rich: rich}
		}
		return matchWorkerCommand(worker, scene, name, args, route.Trigger, route.Trigger+" "+name, "ROUTE_PREFIX")
	}
	worker := table.workers[fallback]
	if worker.id == "" {
		result := messageRouteDecision{code: "ROUTE_NO_WORKER", outcome: "skipped"}
		if scene == "c2c" && head != "" {
			result.reply = unknownCommand
		}
		return result
	}
	if name := commandToken(head); strings.HasPrefix(head, "/") && name != "" {
		for _, grant := range table.grants {
			if grant.workerID == worker.id && !grant.exposeAliases && findCommand(worker.manifest, name) != nil {
				result := messageRouteDecision{code: "ROUTE_ALIAS_HIDDEN", outcome: "skipped"}
				if scene == "c2c" {
					result.reply = unknownCommand
				}
				return result
			}
		}
		return matchWorkerCommand(worker, scene, name, rest, "*", "/"+name, "ROUTE_DEFAULT")
	}
	return messageRouteDecision{code: "ROUTE_DEFAULT", worker: worker}
}

func matchWorkerCommand(worker workerRecord, scene, name, args, route, display, code string) messageRouteDecision {
	spec := findCommand(worker.manifest, name)
	if !commandInScene(spec, scene) {
		result := messageRouteDecision{code: "ROUTE_COMMAND_SCENE_FORBIDDEN", outcome: "skipped"}
		if scene == "c2c" {
			result.reply = "指令 " + display + " 不支持在当前场景使用。"
		}
		return result
	}
	if spec != nil {
		name = spec.Name
	}
	return messageRouteDecision{code: code, worker: worker, command: makeCommand(name, args, route)}
}

func (g *gateway) boundEventRecipient(ctx context.Context, table routeTable, bot botRecord, event *inboundEvent) workerRecord {
	grants := table.eligible(event.scene)
	if event.interaction != nil && isBoundCallback(event.interaction.Data) {
		target := deliveryTarget{scene: event.scene, conversation: event.conversation, thread: event.thread, replyTo: event.messageID}
		workerID, data, err := g.repo.callbackRoute(ctx, bot.id, target, event.interaction.Data)
		if err != nil {
			return workerRecord{}
		}
		for _, grant := range grants {
			if grant.workerID == workerID {
				// Avoid mutating the original event shared with the acknowledgement.
				bound := *event.interaction
				bound.Data = data
				event.interaction = &bound
				return table.workers[workerID]
			}
		}
		return workerRecord{}
	}
	for _, grant := range grants {
		worker := table.workers[grant.workerID]
		if worker.manifest != nil && oneOf(event.kind, worker.manifest.Events...) {
			return worker
		}
	}
	return workerRecord{}
}

// qqHelpFallbackCodes are explicit QQ OpenAPI rejections of Markdown content or capability/URL
// payload shape that were not delivered. Never retry moderation, dedup, quota, or length rejections.
var qqHelpFallbackCodes = map[int64]bool{
	40034011: true, // 无效 markdown content
	40034124: true, // markdown 消息参数错误
	50055:    true, // 无效的 markdown content
	50042:    true, // markdown 列表长达最大值
	40034012: true, // 不允许发送原生 markdown
	50056:    true, // 不允许发送 markdown content
	40034028: true, // 请求参数不允许包含 url
	304003:   true, // URL_NOT_ALLOWED url 未报备
}

func qqHelpCanFallBack(res apiResponse) bool {
	return !res.unknown && !res.retryable && qqHelpFallbackCodes[platformCodeFromResult(res)]
}

func qqHelpPlainText(rich *helpRenderings, fullPlain string) string {
	plain := fullPlain
	if !withinQQBudget(plain) {
		plain = rich.plainCompact
	}
	if !withinQQBudget(plain) {
		plain = boundPlainLines(rich.plainSummary, qqHelpBudgetRunes)
	}
	return qqPlainFallback(plain)
}

// botMarkdownStillAllowed checks that the bot is enabled, credentials are unchanged, and the
// inbound event (for QQ) has not expired before each message part is sent.
func botMarkdownStillAllowed(ctx context.Context, repo *repository, bot botRecord, event inboundEvent) func() apiResponse {
	return func() apiResponse {
		current, err := repo.bot(ctx, bot.id)
		if err != nil || !current.enabled || current.credentials != bot.credentials ||
			!event.expiresAt.IsZero() && !event.expiresAt.After(time.Now()) {
			return errorResult(403, "SCENE_FORBIDDEN", "Bot disabled or reply window expired")
		}
		return apiResponse{}
	}
}

func (g *gateway) directReply(ctx context.Context, bot botRecord, event inboundEvent, text string, rich *helpRenderings) {
	authorize := botMarkdownStillAllowed(ctx, g.repo, bot, event)
	if denied := authorize(); denied.status != 0 {
		return
	}
	target := deliveryTarget{scene: event.scene, conversation: event.conversation, thread: event.thread, replyTo: event.messageID, seq: 1}
	send := g.platforms[bot.platform].send

	// Telegram local help renders Markdown to HTML parts (auto-splitting long menus).
	if bot.platform == "telegram" && rich != nil {
		target.textParts = planTelegramHelp(rich.tgFull, rich.tgCompact)
		ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "sendMessage (text)", alertInstance: bot.createdAt, BotID: bot.id, Platform: bot.platform, Scene: target.scene, MessageCount: max(messageCount(wireObject{property("type", "text")}), len(target.textParts))})
		defer span.finish(0)
		if send == nil {
			span.finishPlatform(deliveryFailed("Unsupported delivery platform"))
			return
		}
		res := send(ctx, workerIdentity{}, bot, target, wireObject{property("type", "text"), property("text", rich.tgFull), property("format", "markdown")}, authorize)
		span.finishPlatform(res)
		return
	}

	// QQ native Markdown is only used for local help in C2C/group chats; fallback is local-only
	// and reuses the same msg_id and msg_seq on deterministic Markdown/permission/URL rejections.
	if bot.platform == "qq" && rich != nil && (event.scene == "c2c" || event.scene == "group") {
		plain := qqHelpPlainText(rich, text)
		md := rich.qqFull
		if !withinQQBudget(md) {
			md = rich.qqCompact
		}
		if !withinQQBudget(md) {
			md = rich.qqSummary
		}
		ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "sendMessage (markdown)", alertInstance: bot.createdAt, BotID: bot.id, Platform: bot.platform, Scene: target.scene, MessageCount: 1})
		defer span.finish(0)
		if send == nil {
			span.finishPlatform(deliveryFailed("Unsupported delivery platform"))
			return
		}
		res := send(ctx, workerIdentity{}, bot, target, wireObject{property("type", "text"), property("format", "markdown"), property("text", md)}, authorize)
		if res.status == 200 || !qqHelpCanFallBack(res) {
			span.finishPlatform(res)
			return
		}
		originCode := platformCodeFromResult(res)
		fallback := send(ctx, workerIdentity{}, bot, target, wireObject{property("type", "text"), property("text", plain)}, authorize)
		span.update(func(r *requestRecord) {
			r.MediaFallback = "QQ markdown rejected (" + strconv.FormatInt(originCode, 10) + ")"
			r.Retries += 1
		})
		span.finishPlatform(withFallbackMeta(fallback, originCode))
		return
	}

	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "sendMessage (text)", alertInstance: bot.createdAt, BotID: bot.id, Platform: bot.platform, Scene: target.scene, MessageCount: 1})
	defer span.finish(0)
	if send != nil {
		span.finishPlatform(send(ctx, workerIdentity{}, bot, target, wireObject{property("type", "text"), property("text", text)}, authorize))
	} else {
		span.finishPlatform(deliveryFailed("Unsupported delivery platform"))
	}
}

func withFallbackMeta(res apiResponse, originCode int64) apiResponse {
	copyBody := map[string]any{}
	if body, ok := res.body.(map[string]any); ok {
		for k, v := range body {
			copyBody[k] = v
		}
	}
	if res.status == 200 {
		copyBody["fallbackUsed"] = true
		copyBody["fallbackFrom"] = originCode
	} else {
		copyBody["fallbackAttemptedFrom"] = originCode
	}
	res.body = copyBody
	return res
}

func (g *gateway) dispatchInbound(ctx context.Context, table routeTable, bot botRecord, worker workerRecord, event inboundEvent, command *inboundCommand) {
	tagRequest(ctx, bot.id, worker.id, bot.platform, event.scene)
	if command != nil {
		if spec := findCommand(worker.manifest, command.Name); spec != nil {
			contextSpan(ctx).update(func(record *requestRecord) { record.Command = spec.Name })
		}
	}
	grant, err := g.repo.grant(ctx, bot.id, worker.id)
	if err != nil || !grant.enabled || grant.inboundMode == "disabled" || !oneOf(event.scene, grant.allowedScenes...) {
		return
	}
	currentBot, err := g.repo.bot(ctx, bot.id)
	if err != nil || !currentBot.enabled || currentBot.credentials != bot.credentials {
		tagCode(ctx, "ROUTE_GRANT_CHANGED", "skipped")
		return
	}
	current, err := g.repo.workerByID(ctx, worker.id)
	if err != nil || !current.enabled || current.signing != worker.signing || optionalString(current.endpoint) != optionalString(worker.endpoint) {
		return
	}
	identity := workerIdentity{id: worker.id, tokenHash: current.hash}
	now := time.Now()
	canReply := !event.noReply && (event.expiresAt.IsZero() || now.Before(event.expiresAt))
	ttl := event.ttl
	if ttl == 0 {
		ttl = 5 * time.Minute
	}
	expiry := now.Add(ttl)
	if canReply && !event.expiresAt.IsZero() {
		expiry = event.expiresAt
		if max := now.Add(time.Hour); expiry.After(max) {
			expiry = max
		}
	}
	contextID := event.messageID
	if event.replyEvent != "" {
		contextID = event.replyEvent
	} else if event.interaction != nil || event.kind == "message.edited" {
		contextID = event.id
	}
	p := replyToken{Version: 1, SessionID: strings.Join([]string{bot.id, event.scene, event.conversation, contextID}, ":"),
		BotID: bot.id, Platform: bot.platform, WorkerID: worker.id, Scene: event.scene, ConversationID: event.conversation,
		SenderID: event.sender.ID, ReplyTo: event.messageID, EventID: event.replyEvent, PrivateReplyUser: event.privateUser,
		ExpiresAt: expiry.UnixMilli(), MaxMessages: event.maxMessages, TraceID: inboundTrace(ctx), ThreadID: event.thread}
	if cs := contextSpan(ctx); cs != nil {
		cs.mu.Lock()
		p.ParentSpanID = cs.record.ID
		cs.mu.Unlock()
	}
	p.AttachmentURLs = event.attachmentURLs
	for _, attachment := range event.attachments {
		if id, ok := attachment["fileId"].(string); ok && id != "" && !oneOf(id, p.FileIDs...) {
			p.FileIDs = append(p.FileIDs, id)
		}
	}
	if event.attachments == nil {
		event.attachments = []map[string]any{}
	}
	reply := map[string]any{"endpoint": g.publicBase + "/v1/replies", "expiresAt": expiry.UTC().Format(apiTimeLayout), "maxMessages": p.MaxMessages}
	if !canReply {
		p.CanReply = &canReply
		reply["canReply"] = false
	}
	reply["token"] = "rpl_" + signToken(g.signingKey, "reply", p)
	conversation := map[string]any{"id": event.conversation}
	if event.thread > 0 {
		conversation["threadId"] = event.thread
	}
	body := map[string]any{"type": firstText(event.kind, "message.created"), "scene": event.scene, "messageId": event.messageID,
		"sender": event.sender, "conversation": conversation, "text": event.text, "command": command, "attachments": event.attachments}
	if event.platformEvent != "" {
		body["platformEvent"] = event.platformEvent
	}
	if event.interaction != nil {
		body["interaction"] = event.interaction
	}
	if len(event.mentions) > 0 {
		body["mentions"] = event.mentions
	}
	if len(event.reference) > 0 {
		body["replyTo"] = event.reference
	}
	if event.raw != nil {
		raw := event.raw
		if bot.platform == "telegram" {
			raw = table.redactTelegram(raw, event.scene, worker.id, 0)
		}
		body["raw"] = raw
	}
	envelope := map[string]any{"version": 1, "deliveryId": event.id, "timestamp": now.UTC().Format(apiTimeLayout),
		"bot": map[string]string{"id": bot.id, "platform": bot.platform}, "event": body, "reply": reply}
	var outcome workerOutcome
	var answer callbackAnswer
	_, _, _, err = g.postWorker(ctx, worker, "event", event.id, envelope, func(payload wireObject) bool {
		var valid bool
		outcome, valid = parseWorkerOutcome(payload, event.maxMessages)
		if event.callbackFeedback != nil {
			answer = telegramCallbackAnswer(payload.object("callbackAnswer"))
		}
		return valid
	})
	if err != nil {
		tagCode(ctx, "ROUTE_DELIVERY_FAILED", "error")
		if canReply && event.scene == "c2c" && oneOf(event.kind, "", "message.created") {
			g.failureNotice(ctx, identity, p, worker.name)
		}
		return
	}
	if event.callbackFeedback != nil {
		if answer.text != "" {
			allowed := func(current workerGrant) bool {
				return current.inboundMode != "disabled" && oneOf(event.scene, current.allowedScenes...)
			}
			if g.authorizeDelivery(ctx, identity, bot, allowed).status != 0 {
				answer = callbackAnswer{}
			}
		}
		event.callbackFeedback <- answer
	}
	if !canReply {
		return
	}
	switch outcome.kind {
	case "reply":
		for _, message := range outcome.messages {
			result := g.sendReply(ctx, identity, p, message, outcome.delivery, true)
			if result.status != 200 {
				tagCode(ctx, "ROUTE_DELIVERY_FAILED", "error")
				if p.Scene == "c2c" && oneOf(event.kind, "", "message.created") {
					g.failureNotice(ctx, identity, p, worker.name)
				}
				break
			}
		}
	case "defer":
		if outcome.notice != nil {
			g.pendingNotice(ctx, identity, p, outcome.notice, outcome.delay)
		}
	}
}

func (g *gateway) failureNotice(ctx context.Context, worker workerIdentity, p replyToken, name string) {
	g.sendReply(ctx, worker, p, wireObject{property("type", "text"), property("text", "服务「"+name+"」暂时不可用，请稍后重试。")}, "", false)
}

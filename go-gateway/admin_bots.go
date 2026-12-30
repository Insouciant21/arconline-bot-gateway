package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var (
	qqGroupID           = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	telegramMenuCommand = regexp.MustCompile(`^[a-z0-9_]{1,32}$`)
)

func (g *gateway) botCredentials(platform string, body wireObject, existing botRecord) (string, error) {
	adapter, ok := g.platforms[platform]
	if !ok {
		return "", errors.New("Unsupported bot platform")
	}
	cred, err := adapter.credentials(body, existing)
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(cred)
	if err != nil {
		return "", err
	}
	return g.repo.encrypt(data), nil
}

func (g *gateway) qqBotCredentials(body wireObject, existing botRecord) (any, error) {
	current, _ := g.repo.credentials(existing.credentials)
	current.AppID = firstText(jsTrim(body.text("appId")), current.AppID)
	current.ClientSecret = firstText(jsTrim(body.text("clientSecret")), current.ClientSecret)
	if current.AppID == "" || current.ClientSecret == "" {
		return nil, errors.New("QQ bot requires non-empty appId and clientSecret")
	}
	if body.has("extendedReplyGroups") {
		raw, ok := body.get("extendedReplyGroups").([]any)
		ids := stringArray(raw)
		if !ok || len(ids) > 1000 || len(ids) != len(raw) {
			return nil, errors.New("Invalid extendedReplyGroups")
		}
		current.ExtendedReplyGroups = nil
		for _, id := range ids {
			if !qqGroupID.MatchString(id) {
				return nil, errors.New("Invalid extendedReplyGroups")
			}
			if !oneOf(id, current.ExtendedReplyGroups...) {
				current.ExtendedReplyGroups = append(current.ExtendedReplyGroups, id)
			}
		}
	}
	current.UseWebSocket = boolOr(body, "useWebSocket", current.UseWebSocket)
	if body.get("webSocketIntents") != nil {
		n, valid := safeInteger(body.get("webSocketIntents"))
		if !valid || n < 1 || n > 0x7fffffff {
			return nil, errors.New("QQ WebSocket intents must be a positive 31-bit integer")
		}
		current.WebSocketIntents = n
	}
	return current, nil
}

func (g *gateway) telegramBotCredentials(body wireObject, existing botRecord) (any, error) {
	current, _ := g.repo.telegramCredentials(existing)
	token := firstText(jsTrim(body.text("botToken")), current.BotToken)
	current.WebhookSecret = firstText(jsTrim(body.text("webhookSecret")), current.WebhookSecret)
	if !telegramTokenPattern.MatchString(token) {
		return nil, errors.New("Telegram bot requires a valid botToken")
	}
	if !telegramSecretPattern.MatchString(current.WebhookSecret) {
		return nil, errors.New("Telegram bot requires a webhookSecret (8-256 characters of A-Za-z0-9_-)")
	}
	username, submitted := body.get("botUsername").(string)
	username = strings.TrimPrefix(jsTrim(username), "@")
	if current.BotToken != "" && current.BotToken != token {
		if !submitted || strings.EqualFold(username, current.BotUsername) {
			username = ""
		}
		current.BotUsername, current.BotUsernames = username, nil
	} else if submitted {
		current.BotUsername = username
	}
	current.BotToken = token
	return current, nil
}

func (g *gateway) adminCreateBot(w http.ResponseWriter, r *http.Request) {
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	id, platform := jsTrim(body.text("id")), strings.ToLower(jsTrim(body.text("platform")))
	if !recordID.MatchString(id) || g.platforms[platform].credentials == nil {
		adminError(w, 400, "Invalid bot id or unsupported platform")
		return
	}
	encrypted, err := g.botCredentials(platform, body.object("credentials"), botRecord{})
	if err != nil {
		adminError(w, 400, err.Error())
		return
	}
	now := time.Now().UTC().Format(apiTimeLayout)
	saved, err := scanBot(g.repo.db.QueryRowContext(r.Context(), `INSERT INTO bots
		(id, platform, label, credentials_enc, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO NOTHING RETURNING `+botColumns, id, platform, nullString(jsTrim(body.text("label"))), encrypted, boolOr(body, "enabled", true), now, now))
	if errors.Is(err, sql.ErrNoRows) {
		adminError(w, 409, "Bot already exists")
		return
	}
	if err != nil {
		adminDBError(w, err, "")
		return
	}
	g.adminChanged("bots")
	writeJSON(w, 201, map[string]any{"bot": g.repo.publicBot(saved)})
}

func (g *gateway) adminEditBot(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	bot, err := g.repo.bot(ctx, r.PathValue("id"))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	body, ok := adminReadBody(w, r)
	if !ok {
		return
	}
	var encrypted *string
	if body.has("credentials") {
		updated, err := g.botCredentials(bot.platform, body.object("credentials"), bot)
		if err != nil {
			adminError(w, 400, err.Error())
			return
		}
		encrypted = &updated
	}
	var enabled any
	if value, ok := body.get("enabled").(bool); ok {
		enabled = value
	}
	saved, err := scanBot(g.repo.db.QueryRowContext(ctx, `UPDATE bots SET
		label = CASE WHEN ? THEN ? ELSE label END, credentials_enc = COALESCE(?, credentials_enc),
		enabled = COALESCE(?, enabled), updated_at = ? WHERE id = ? AND (? IS NULL OR credentials_enc = ?) RETURNING `+botColumns,
		body.has("label"), nullString(jsTrim(body.text("label"))), encrypted, enabled, time.Now().UTC().Format(apiTimeLayout), bot.id, encrypted, bot.credentials))
	if errors.Is(err, sql.ErrNoRows) && encrypted != nil {
		if current, lookup := g.repo.bot(ctx, bot.id); lookup == nil && current.credentials != bot.credentials {
			adminError(w, 409, "Bot credentials changed while editing")
			return
		}
	}
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	g.adminChanged("bots")
	writeJSON(w, 200, map[string]any{"bot": g.repo.publicBot(saved)})
}

func telegramMenu(commands []platformCommand) []platformCommand {
	result := []platformCommand{}
	for _, item := range commands {
		name := strings.ToLower(strings.TrimLeft(item.Command, "/"))
		if telegramMenuCommand.MatchString(name) {
			result = append(result, platformCommand{Command: name, Description: truncateUTF16(firstText(item.Description, item.Command), 256)})
		}
		if len(result) == 100 {
			break
		}
	}
	return result
}

func (g *gateway) adminSyncBot(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	bot, err := g.repo.bot(ctx, r.PathValue("id"))
	if err != nil {
		adminDBError(w, err, "Bot not found")
		return
	}
	sync := g.platforms[bot.platform].sync
	if sync == nil {
		adminError(w, 400, "平台 "+bot.platform+" 不支持远程 Webhook/菜单同步，请在对应开发者后台手动配置回调地址。")
		return
	}
	sync(w, r, bot)
}

func (g *gateway) syncTelegramBot(w http.ResponseWriter, r *http.Request, bot botRecord) {
	ctx := r.Context()
	cred, valid := g.repo.telegramCredentials(bot)
	if !valid {
		adminError(w, 400, "Invalid Telegram bot credentials")
		return
	}
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "syncPlatformConfig", alertInstance: bot.createdAt, BotID: bot.id, Platform: "telegram"})
	observed := apiResponse{status: http.StatusOK}
	defer func() { span.finishPlatform(observed) }()
	table, err := g.routingTable(ctx, bot.id)
	if err != nil {
		observed.status = http.StatusServiceUnavailable
		adminDBError(w, err, "")
		return
	}
	var details []string
	if g.publicBase == "" {
		details = append(details, "PUBLIC_BASE_URL 未配置，已跳过 setWebhook，仅同步命令菜单。")
	}
	var identity struct {
		Username        string   `json:"username"`
		ActiveUsernames []string `json:"active_usernames"`
		ReadsAll        *bool    `json:"can_read_all_group_messages"`
	}
	result := map[string]any{"ok": true, "webhookSynced": false}
	old := cred
	if failure := g.tg.call(ctx, cred.BotToken, "getMe", map[string]any{}, nil, &identity); failure != nil {
		details = append(details, "getMe 获取 Bot 信息失败（已跳过用户名回填）："+failure.message)
	} else {
		if identity.ReadsAll != nil {
			result["privacyEnabled"] = !*identity.ReadsAll
			if !*identity.ReadsAll {
				details = append(details, "注意：Bot 当前开启了 Privacy Mode，群里的普通文本消息不会推送给网关。")
			}
		}
		if identity.Username != "" {
			cred.BotUsername = strings.TrimPrefix(identity.Username, "@")
			cred.BotUsernames = nil
			seen := map[string]bool{}
			for _, u := range append([]string{cred.BotUsername}, identity.ActiveUsernames...) {
				name := strings.TrimPrefix(u, "@")
				key := strings.ToLower(name)
				if name != "" && !seen[key] {
					cred.BotUsernames = append(cred.BotUsernames, name)
					seen[key] = true
				}
			}
			if len(cred.BotUsernames) <= 1 {
				cred.BotUsernames = nil
			}
			if old.BotUsername != "" && !strings.EqualFold(old.BotUsername, cred.BotUsername) {
				details = append(details, "已将配置的 botUsername 更正为 "+cred.BotUsername+"。")
			}
		}
	}
	call := func(method string, fields map[string]any) bool {
		if failure := g.tg.call(ctx, cred.BotToken, method, fields, nil, nil); failure != nil {
			observed = failure.response("telegram")
			writeJSON(w, 502, map[string]any{"ok": false, "error": failure.message})
			return false
		}
		return true
	}
	if g.publicBase != "" {
		if !call("setWebhook", map[string]any{"url": g.publicBase + "/webhooks/telegram/" + url.PathEscape(bot.id), "secret_token": cred.WebhookSecret,
			"allowed_updates": []string{"message", "edited_message", "channel_post", "edited_channel_post", "callback_query", "my_chat_member", "chat_join_request", "message_reaction"}}) {
			return
		}
		result["webhookSynced"] = true
	}
	private := telegramMenu(table.preview("telegram", []string{"c2c"}).PlatformCommands)
	group := telegramMenu(table.preview("telegram", []string{"group"}).PlatformCommands)
	if !call("setMyCommands", map[string]any{"commands": private}) ||
		!call("setMyCommands", map[string]any{"commands": group, "scope": map[string]string{"type": "all_group_chats"}}) ||
		!call("setMyCommands", map[string]any{"commands": private, "scope": map[string]string{"type": "all_private_chats"}}) {
		return
	}
	if identity.Username != "" {
		raw, _ := json.Marshal(cred)
		mutation, err := g.repo.db.ExecContext(ctx, "UPDATE bots SET credentials_enc = ?, updated_at = ? WHERE id = ? AND credentials_enc = ?",
			g.repo.encrypt(raw), time.Now().UTC().Format(apiTimeLayout), bot.id, bot.credentials)
		if err != nil {
			observed.status = http.StatusServiceUnavailable
			adminDBError(w, err, "")
			return
		}
		n, _ := mutation.RowsAffected()
		if n == 0 {
			details = append(details, "同步期间 Bot 凭据已变更，已跳过用户名回写。")
		} else {
			g.adminChanged("bots")
		}
	}
	distinct := map[string]bool{}
	for _, item := range append(private, group...) {
		distinct[item.Command] = true
	}
	result["commandsSynced"] = len(distinct)
	if len(details) > 0 {
		result["detail"] = strings.Join(details, " ")
	}
	writeJSON(w, 200, result)
}

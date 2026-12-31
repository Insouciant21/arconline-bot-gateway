package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	qqPanelManagedRemark = "bot-gateway 自动同步指令面板"
	qqPanelMaxItems      = 20
	qqPanelMaxNameWidth  = 14
	qqPanelMaxDescWidth  = 30
)

type qqPanelItem struct {
	Type string `json:"type"`
	Name string `json:"name"`
	Desc string `json:"desc,omitempty"`
}

type qqPanelBody struct {
	Items  []qqPanelItem `json:"items"`
	Remark string        `json:"remark"`
}

type qqPanelRecord struct {
	PanelID    string      `json:"panel_id"`
	Scope      string      `json:"scope"`
	TargetType string      `json:"target_type"`
	Panel      qqPanelBody `json:"panel"`
}

type qqPanelListResponse struct {
	Records    []qqPanelRecord `json:"records"`
	NextCursor string          `json:"next_cursor"`
	IsEnd      bool            `json:"is_end"`
}

// qqDisplayWidth matches QQ's documented panel budget ("最多 14 个字符，约 7 个中文汉字").
func qqDisplayWidth(s string) int {
	w := 0
	for _, r := range s {
		if r < 128 {
			w++
		} else {
			w += 2
		}
	}
	return w
}

func qqTruncateWidth(s string, maxWidth int) string {
	s = strings.Join(strings.Fields(s), " ")
	if qqDisplayWidth(s) <= maxWidth {
		return s
	}
	w, lastGood := 0, 0
	for i, r := range s {
		rw := 1
		if r >= 128 {
			rw = 2
		}
		if w+rw > maxWidth {
			return strings.TrimSpace(s[:lastGood])
		}
		w += rw
		lastGood = i + utf8.RuneLen(r)
	}
	return strings.TrimSpace(s[:lastGood])
}

func sameQQPanelItems(a, b []qqPanelItem) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// buildQQPanelItems derives clickable slash-command entries from the route preview.
// Panel commands are filled into the user's input box on tap, so only placeholder-free
// triggers (prefixes and short aliases) are included, never raw argument placeholders.
func buildQQPanelItems(preview routingPreview) (items []qqPanelItem, skipped int) {
	items = append(items, qqPanelItem{Type: "command", Name: "/help", Desc: "查看当前机器人可用指令"})
	seen := map[string]bool{"/help": true}
	for _, cmd := range preview.PlatformCommands {
		command := strings.ToLower(strings.TrimLeft(cmd.Command, "/"))
		trigger := "/" + command
		if command == "" || command == "help" || seen[trigger] || !commandName.MatchString(command) {
			continue
		}
		seen[trigger] = true
		if qqDisplayWidth(trigger) > qqPanelMaxNameWidth {
			skipped++
			continue
		}
		desc := qqTruncateWidth(firstText(cmd.Description, "触发 "+trigger), qqPanelMaxDescWidth)
		items = append(items, qqPanelItem{Type: "command", Name: trigger, Desc: desc})
		if len(items) == qqPanelMaxItems {
			break
		}
	}
	return items, skipped
}

func (g *gateway) listManagedQQPanels(ctx context.Context, cred qqCredentials, scope string) ([]qqPanelRecord, *deliveryError) {
	var managed []qqPanelRecord
	cursor := ""
	for page := 0; page < 10; page++ {
		q := url.Values{"scope": {scope}, "limit": {"50"}}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		resp, failure := g.qq.request(ctx, cred, http.MethodGet, "/v2/panels?"+q.Encode(), nil, false, qqTimeout, false)
		if failure != nil {
			return nil, failure
		}
		var body qqPanelListResponse
		if err := json.Unmarshal(resp.Raw, &body); err != nil {
			return nil, &deliveryError{message: "QQ returned invalid panel list JSON", upstreamStatus: resp.HTTPStatus}
		}
		for _, rec := range body.Records {
			if rec.Scope == scope && rec.TargetType == "all" && strings.HasPrefix(rec.Panel.Remark, "bot-gateway ") {
				managed = append(managed, rec)
			}
		}
		if body.IsEnd || body.NextCursor == "" || body.NextCursor == cursor {
			return managed, nil
		}
		cursor = body.NextCursor
	}
	return managed, nil
}

func (g *gateway) syncQQPanels(w http.ResponseWriter, r *http.Request, bot botRecord) {
	ctx := r.Context()
	cred, err := g.repo.credentials(bot.credentials)
	if err != nil || cred.AppID == "" || cred.ClientSecret == "" {
		adminError(w, 400, "Invalid QQ bot credentials")
		return
	}
	ctx, span := g.beginSpan(ctx, requestRecord{Kind: "platform", Operation: "syncPlatformConfig", alertInstance: bot.createdAt, BotID: bot.id, Platform: "qq"})
	observed := apiResponse{status: http.StatusOK}
	defer func() { span.finishPlatform(observed) }()

	table, err := g.routingTable(ctx, bot.id)
	if err != nil {
		observed.status = http.StatusServiceUnavailable
		adminDBError(w, err, "")
		return
	}

	result := map[string]any{"ok": true, "panels": []map[string]any{}}
	panels := result["panels"].([]map[string]any)
	var details []string
	totalItems := 0

	for _, scene := range []string{"c2c", "group"} {
		preview := table.preview("qq", []string{scene})
		items, skipped := buildQQPanelItems(preview)
		scopeInfo := map[string]any{"scope": scene, "items": len(items), "skippedLongNames": skipped}

		existing, failure := g.listManagedQQPanels(ctx, cred, scene)
		if failure != nil {
			res := failure.response("qq")
			observed = res
			scopeInfo["error"] = res.body
			panels = append(panels, scopeInfo)
			writeJSON(w, http.StatusBadGateway, map[string]any{
				"ok": false, "error": "同步 QQ " + scene + " 指令面板失败：" + apiErrorText(res), "panels": panels,
			})
			return
		}

		// Prefer updating the first gateway-managed global panel; never touch user-created or specific panels.
		action := "created"
		switch {
		case len(existing) == 0:
			resp, failure := g.qq.request(ctx, cred, http.MethodPost, "/v2/panels", map[string]any{
				"scope":       scene,
				"target_type": "all",
				"panel":       qqPanelBody{Items: items, Remark: qqPanelManagedRemark},
			}, false, qqTimeout, false)
			if failure != nil {
				observed = failure.response("qq")
				scopeInfo["error"] = observed.body
				panels = append(panels, scopeInfo)
				writeJSON(w, http.StatusBadGateway, map[string]any{
					"ok": false, "error": "创建 QQ " + scene + " 指令面板失败：" + apiErrorText(observed), "panels": panels,
				})
				return
			}
			var created struct {
				PanelID string `json:"panel_id"`
			}
			_ = json.Unmarshal(resp.Raw, &created)
			scopeInfo["panelId"] = created.PanelID
		default:
			managed := existing[0]
			scopeInfo["panelId"] = managed.PanelID
			if managed.Panel.Remark == qqPanelManagedRemark && sameQQPanelItems(managed.Panel.Items, items) {
				action = "unchanged"
			} else {
				if _, failure := g.qq.request(ctx, cred, http.MethodPut, "/v2/panels/"+url.PathEscape(managed.PanelID), map[string]any{
					"panel": qqPanelBody{Items: items, Remark: qqPanelManagedRemark},
				}, false, qqTimeout, false); failure != nil {
					observed = failure.response("qq")
					scopeInfo["error"] = observed.body
					panels = append(panels, scopeInfo)
					writeJSON(w, http.StatusBadGateway, map[string]any{
						"ok": false, "error": "更新 QQ " + scene + " 指令面板失败：" + apiErrorText(observed), "panels": panels,
					})
					return
				}
				action = "updated"
			}
		}

		if len(existing) > 1 {
			details = append(details, scene+" 场景存在多个网关同步面板，已更新其中一个。")
		}
		scopeInfo["action"] = action
		panels = append(panels, scopeInfo)
		totalItems += len(items)
	}

	result["commandsSynced"] = totalItems
	result["panels"] = panels
	details = append([]string{"QQ 指令面板已同步（点击指令会填入输入框，发送后由网关处理；QQ 客户端可能有缓存延迟）。"}, details...)
	for _, info := range panels {
		if n, _ := info["skippedLongNames"].(int); n > 0 {
			details = append(details, info["scope"].(string)+" 有 "+strconv.Itoa(n)+" 条命令因面板名称长度限制（14 字符）未放入。")
		}
	}
	result["detail"] = strings.Join(details, " ")
	writeJSON(w, http.StatusOK, result)
}

func apiErrorText(res apiResponse) string {
	if body, ok := res.body.(map[string]any); ok {
		if msg, ok := body["error"].(string); ok && msg != "" {
			return msg
		}
	}
	return "unknown error"
}

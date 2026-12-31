package main

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// Conservative gateway-side layout budgets (not asserted platform limits).
const (
	qqHelpBudgetRunes = 1200
	tgHelpMaxParts    = 4
)

type helpRenderings struct {
	tgFull, tgCompact string // Markdown source for Telegram HTML conversion
	qqFull, qqCompact string // QQ native Markdown content
	qqSummary         string // QQ Markdown entry-only fallback
	plainCompact      string // compact plain fallback when full plain text is too long
	plainSummary      string // entry-only plain fallback for very long menus
}

type helpItem struct {
	form string // invocation form(s), identical to the plain menu
	desc string
}

type helpGroup struct {
	title        string
	desc         string
	prefix       string // effective command prefix (route.Kind == "prefix"), if any
	items        []helpItem
	hasSceneCmds bool
}

type helpStyle struct {
	markdown bool
	field    func(string) string // dynamic worker text normalization
	form     func(string) string // invocation formatting (plain for QQ, code span for TG)
	sep      string              // separator between invocation and description
	indent   string              // prefix before each command line (plain) vs bullet
}

func renderHelpBot(title string, groups []helpGroup, compact bool, st helpStyle) string {
	if len(groups) == 0 {
		if st.markdown {
			return "**" + st.field(title) + "**\n当前暂未开放任何可用功能。"
		}
		return title + " 当前暂未开放任何可用功能。"
	}
	var heading string
	if st.markdown {
		heading = "**" + st.field(title) + " · 可用指令**"
	} else {
		heading = title + " 可用指令："
	}
	lines := []string{heading}
	if !st.markdown {
		lines = append(lines, "")
	}
	for _, group := range groups {
		lines = append(lines, "")
		lines = append(lines, renderHelpGroupLines(group, compact, st, false)...)
	}
	return strings.Join(lines, "\n")
}

func renderHelpGroupLines(group helpGroup, compact bool, st helpStyle, workerMode bool) []string {
	var lines []string
	if st.markdown {
		lines = append(lines, "**"+st.field(group.title)+"**")
		if !compact && group.desc != "" {
			lines = append(lines, st.field(group.desc))
		}
		lines = append(lines, "")
	} else if workerMode {
		line := group.title
		if !compact && group.desc != "" {
			line += " — " + group.desc
		}
		lines = append(lines, line)
	} else {
		heading := "【" + group.title + "】"
		if !compact && group.desc != "" {
			heading += " " + group.desc
		}
		lines = append(lines, heading)
	}

	for _, item := range group.items {
		if item.form == "" {
			continue
		}
		line := st.indent + st.form(item.form)
		if !compact && item.desc != "" {
			sep := st.sep
			if workerMode && !st.markdown {
				sep = "  "
			}
			line += sep + st.field(item.desc)
		}
		lines = append(lines, line)
	}
	if workerMode && !group.hasSceneCmds {
		lines = append(lines, "（该服务未声明当前场景子命令）")
	}
	return lines
}

func renderWorkerHelpSummary(group helpGroup, st helpStyle) string {
	lines := make([]string, 0, len(group.items))
	for _, item := range group.items {
		if item.form != "" {
			lines = append(lines, st.indent+st.form(firstToken(item.form)))
		}
	}
	if len(lines) == 0 {
		return "（该服务未声明当前场景子命令）"
	}
	if st.markdown {
		return strings.Join(lines, "\n")
	}
	return strings.Join(lines, "  ")
}

func firstToken(s string) string {
	head, _ := splitToken(s)
	return head
}

// boundPlainLines trims whole lines only (never mid-command) to fit the budget.
func boundPlainLines(s string, budget int) string {
	if utf8.RuneCountInString(s) <= budget {
		return s
	}
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	used := 0
	for _, line := range lines {
		cost := utf8.RuneCountInString(line) + 1
		if used+cost > budget-50 {
			break
		}
		out = append(out, line)
		used += cost
	}
	const note = "…（内容过长已省略部分，请按服务前缀加 help 查看）"
	return strings.Join(out, "\n") + "\n" + note
}

func helpAliases(routes []commandRoute, worker string) (string, map[string][]string) {
	prefix := ""
	aliases := make(map[string][]string)
	for _, route := range routes {
		if route.WorkerID != worker {
			continue
		}
		if route.Kind == "prefix" {
			prefix = route.Trigger
		} else if route.CommandName != nil {
			name := *route.CommandName
			aliases[name] = append(aliases[name], route.Trigger)
		}
	}
	return prefix, aliases
}

func preferredUsage(usage string, forms []string) string {
	lower := strings.ToLower(usage)
	for _, alias := range forms {
		if strings.HasPrefix(lower, strings.ToLower(alias)) {
			return usage
		}
	}
	return forms[0]
}

func buildWorkerHelpGroup(worker workerRecord, routes []commandRoute, scene string) helpGroup {
	prefix, aliases := helpAliases(routes, worker.id)
	group := helpGroup{title: worker.name, desc: optionalString(worker.description), prefix: prefix}
	for _, command := range workerCommands(worker) {
		if !commandInScene(&command, scene) {
			continue
		}
		group.hasSceneCmds = true
		forms := aliases[command.Name]
		if prefix != "" {
			forms = append([]string{prefix + " " + command.Name}, forms...)
		}
		if len(forms) > 0 {
			group.items = append(group.items, helpItem{form: strings.Join(forms, " / "), desc: command.Description})
		}
	}
	return group
}

func (t routeTable) buildBotHelpGroups(scene string, routes []commandRoute, fallback string) []helpGroup {
	groups := make([]helpGroup, 0)
	for _, grant := range t.eligible(scene) {
		worker := t.workers[grant.workerID]
		prefix, aliases := helpAliases(routes, worker.id)
		group := helpGroup{title: worker.name, desc: optionalString(worker.description), prefix: prefix}
		for _, command := range workerCommands(worker) {
			if !commandInScene(&command, scene) {
				continue
			}
			group.hasSceneCmds = true
			display := ""
			if forms := aliases[command.Name]; len(forms) > 0 {
				display = preferredUsage(command.Usage, forms)
			} else if prefix != "" {
				display = prefix + " " + command.Name
			}
			if display != "" {
				group.items = append(group.items, helpItem{form: display, desc: command.Description})
			}
		}
		if !group.hasSceneCmds && prefix != "" {
			group.items = append(group.items, helpItem{form: prefix + " <参数>"})
		}
		if len(group.items) == 0 && fallback == worker.id {
			group.items = append(group.items, helpItem{form: "（直接发送消息即可交互）"})
		}
		if len(group.items) > 0 {
			groups = append(groups, group)
		}
	}
	return groups
}

var plainHelpStyle = helpStyle{field: func(s string) string { return s }, form: func(s string) string { return s }, sep: " — ", indent: "  "}
var tgHelpStyle = helpStyle{markdown: true, field: tgEscapeText, form: tgCodeSpan, sep: " — ", indent: "- "}
var qqHelpStyle = helpStyle{markdown: true, field: qqPlainField, form: qqPlainField, sep: " — ", indent: "- "}

// renderBotHelpSummary lists only entry commands, never truncating mid-command.
func renderBotHelpSummary(title string, groups []helpGroup, st helpStyle) string {
	heading := title + " 可用服务："
	if st.markdown {
		heading = "**" + st.field(title) + " · 可用服务**"
	}
	lines := []string{heading}
	if !st.markdown {
		lines = append(lines, "")
	}
	for _, group := range groups {
		lines = append(lines, "")
		if group.prefix != "" {
			lines = append(lines, st.indent+st.form(group.prefix)+" help — "+st.field(group.title))
		} else {
			lines = append(lines, st.indent+st.field(group.title))
		}
	}
	return strings.Join(lines, "\n")
}

func botHelpRenderings(t routeTable, bot botRecord, scene string, routes []commandRoute, fallback string) (string, *helpRenderings) {
	title := firstText(optionalString(bot.label), bot.id)
	groups := t.buildBotHelpGroups(scene, routes, fallback)
	return renderHelpBot(title, groups, false, plainHelpStyle), &helpRenderings{
		tgFull:       renderHelpBot(title, groups, false, tgHelpStyle),
		tgCompact:    renderHelpBot(title, groups, true, tgHelpStyle),
		qqFull:       renderHelpBot(title, groups, false, qqHelpStyle),
		qqCompact:    renderHelpBot(title, groups, true, qqHelpStyle),
		qqSummary:    renderBotHelpSummary(title, groups, qqHelpStyle),
		plainCompact: boundPlainLines(renderHelpBot(title, groups, true, plainHelpStyle), qqHelpBudgetRunes),
		plainSummary: boundPlainLines(renderBotHelpSummary(title, groups, plainHelpStyle), qqHelpBudgetRunes),
	}
}

func workerHelpRenderings(worker workerRecord, routes []commandRoute, scene string) (string, *helpRenderings) {
	group := buildWorkerHelpGroup(worker, routes, scene)
	return renderWorkerPlain(group, false), &helpRenderings{
		tgFull:       strings.Join(renderHelpGroupLines(group, false, tgHelpStyle, true), "\n"),
		tgCompact:    strings.Join(renderHelpGroupLines(group, true, tgHelpStyle, true), "\n"),
		qqFull:       strings.Join(renderHelpGroupLines(group, false, qqHelpStyle, true), "\n"),
		qqCompact:    strings.Join(renderHelpGroupLines(group, true, qqHelpStyle, true), "\n"),
		qqSummary:    renderWorkerHelpSummary(group, qqHelpStyle),
		plainCompact: boundPlainLines(renderWorkerPlain(group, true), qqHelpBudgetRunes),
		plainSummary: boundPlainLines(renderWorkerHelpSummary(group, plainHelpStyle), qqHelpBudgetRunes),
	}
}

func renderWorkerPlain(group helpGroup, compact bool) string {
	return strings.Join(renderHelpGroupLines(group, compact, plainHelpStyle, true), "\n")
}

// --- Telegram Markdown escaping & code spans ---

func tgEscapeText(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	var b strings.Builder
	for _, r := range s {
		switch r {
		case '\\', '*', '_', '`', '[', ']', '#', '>':
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

func tgCodeSpan(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	maxRun, run := 0, 0
	for _, r := range s {
		if r == '`' {
			run++
			if run > maxRun {
				maxRun = run
			}
		} else {
			run = 0
		}
	}
	fence := strings.Repeat("`", maxRun+1)
	if strings.HasPrefix(s, "`") || strings.HasSuffix(s, "`") {
		return fence + " " + s + " " + fence
	}
	return fence + s + fence
}

func planTelegramHelp(full, compact string) []string {
	parts := planTGMarkdown(full)
	if len(parts) > tgHelpMaxParts && compact != "" && compact != full {
		parts = planTGMarkdown(compact)
	}
	if len(parts) > tgHelpMaxParts {
		parts = append(append([]string(nil), parts[:tgHelpMaxParts-1]...), "指令较多，已省略部分列表。发送各服务的前缀加 help（如 /前缀 help）可查看详细指令。")
	}
	return parts
}

func planTGMarkdown(md string) []string {
	return planTelegramText(wireObject{property("type", "text"), property("format", "markdown"), property("text", md)})
}

// --- QQ native Markdown normalization ---
// QQ official Markdown supports headings (#/##), bold/italic, links, images, lists, and blockquotes,
// but NOT backtick inline code. Dynamic fields are normalized to plain text so only gateway-emitted
// syntax is Markdown.

var qqURLScheme = regexp.MustCompile(`https?://`)

var qqFieldReplacer = strings.NewReplacer(
	"<", "「", ">", "」",
	"[", "（", "]", "）",
	"|", "｜",
	"`", "'",
	"\\", "＼",
	"*", "＊",
	"~", "～",
	"#", "＃",
)

func qqPlainField(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	return qqFieldReplacer.Replace(qqURLScheme.ReplaceAllString(s, ""))
}

// qqPlainFallback strips URL schemes from the plain fallback too, so a URL-related Markdown
// rejection is less likely to immediately re-trigger URL allowlist checks on plain text.
func qqPlainFallback(s string) string {
	return strings.TrimSpace(qqURLScheme.ReplaceAllString(s, ""))
}

func withinQQBudget(s string) bool {
	return utf8.RuneCountInString(s) <= qqHelpBudgetRunes
}

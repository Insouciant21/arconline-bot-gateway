package main

import "strings"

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

func workerHelp(worker workerRecord, routes []commandRoute, scene string) string {
	lines := []string{worker.name}
	if description := optionalString(worker.description); description != "" {
		lines[0] += " — " + description
	}
	prefix, aliases := helpAliases(routes, worker.id)
	hasCommands := false
	for _, command := range workerCommands(worker) {
		if !commandInScene(&command, scene) {
			continue
		}
		hasCommands = true
		forms := aliases[command.Name]
		if prefix != "" {
			forms = append([]string{prefix + " " + command.Name}, forms...)
		}
		if len(forms) > 0 {
			line := strings.Join(forms, " / ")
			if command.Description != "" {
				line += "  " + command.Description
			}
			lines = append(lines, line)
		}
	}
	if !hasCommands {
		lines = append(lines, "（该服务未声明当前场景子命令）")
	}
	return strings.Join(lines, "\n")
}

func (t routeTable) botHelp(bot botRecord, scene string, routes []commandRoute, fallback string) string {
	title := firstText(optionalString(bot.label), bot.id)
	lines := []string{title + " 可用指令：", ""}
	for _, grant := range t.eligible(scene) {
		worker := t.workers[grant.workerID]
		prefix, aliases := helpAliases(routes, worker.id)
		var commands []string
		hasCommands := false
		for _, command := range workerCommands(worker) {
			if !commandInScene(&command, scene) {
				continue
			}
			hasCommands = true
			display := ""
			if forms := aliases[command.Name]; len(forms) > 0 {
				display = forms[0]
				for _, alias := range forms {
					if strings.HasPrefix(strings.ToLower(command.Usage), alias) {
						display = command.Usage
						break
					}
				}
			} else if prefix != "" {
				display = prefix + " " + command.Name
			}
			if display != "" {
				if command.Description != "" {
					display += " — " + command.Description
				}
				commands = append(commands, "  "+display)
			}
		}
		if !hasCommands && prefix != "" {
			commands = append(commands, "  "+prefix+" <参数>")
		}
		if len(commands) == 0 && fallback == worker.id {
			commands = append(commands, "  （直接发送消息即可交互）")
		}
		if len(commands) > 0 {
			title := "【" + worker.name + "】"
			if description := optionalString(worker.description); description != "" {
				title += " " + description
			}
			lines = append(append(lines, title), commands...)
		}
	}
	if len(lines) == 2 {
		return title + " 当前暂未开放任何可用功能。"
	}
	return strings.Join(lines, "\n")
}

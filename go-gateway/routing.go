package main

import (
	"cmp"
	"context"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

var (
	allScenes       = []string{"c2c", "group", "channel", "channelDm"}
	startHead       = regexp.MustCompile(`(?i)^/start(?:@[a-z0-9_]{3,32})?$`)
	editedStartHead = regexp.MustCompile(`(?i)^/start(?:@\S*)?$`)
)

type commandRoute struct {
	Trigger     string   `json:"trigger"`
	Kind        string   `json:"kind"`
	WorkerID    string   `json:"workerId"`
	WorkerName  string   `json:"workerName"`
	CommandName *string  `json:"commandName"`
	Description string   `json:"description"`
	Usage       string   `json:"usage"`
	Scenes      []string `json:"scenes"`
	Priority    int      `json:"priority"`
}

type routeConflict struct {
	Trigger        string `json:"trigger"`
	Scene          string `json:"scene"`
	WinnerWorkerID string `json:"winnerWorkerId"`
	ShadowedID     string `json:"shadowedWorkerId"`
}

type routeWarning struct {
	Code     string `json:"code"`
	Scene    string `json:"scene"`
	WorkerID string `json:"workerId"`
	Message  string `json:"message"`
}

type platformCommand struct {
	Command     string `json:"command"`
	Description string `json:"description"`
}

type routingPreview struct {
	Routes           []commandRoute    `json:"routes"`
	DefaultWorkerID  *string           `json:"defaultWorkerId"`
	Conflicts        []routeConflict   `json:"conflicts"`
	Warnings         []routeWarning    `json:"warnings"`
	PlatformCommands []platformCommand `json:"platformCommands"`
}

type routeTable struct {
	grants  []workerGrant
	workers map[string]workerRecord
}

func (g *gateway) routingTable(ctx context.Context, botID string) (routeTable, error) {
	grants, err := g.repo.botGrants(ctx, botID)
	if err != nil {
		return routeTable{}, err
	}
	if len(grants) > 1 {
		// The TypeScript container uses Node's en-US localeCompare to break priority ties.
		collator := collate.New(language.AmericanEnglish)
		slices.SortStableFunc(grants, func(a, b workerGrant) int {
			if order := cmp.Compare(a.priority, b.priority); order != 0 {
				return order
			}
			return collator.CompareString(a.workerID, b.workerID)
		})
	}
	workers, err := g.repo.routingWorkers(ctx, botID)
	return routeTable{grants: grants, workers: workers}, err
}

func (t routeTable) eligible(scene string) []workerGrant {
	grants := make([]workerGrant, 0, len(t.grants))
	for _, grant := range t.grants {
		worker := t.workers[grant.workerID]
		if grant.enabled && grant.inboundMode != "disabled" && oneOf(scene, grant.allowedScenes...) &&
			worker.enabled && optionalString(worker.endpoint) != "" {
			if grant.inboundMode == "exclusive" {
				return []workerGrant{grant}
			}
			grants = append(grants, grant)
		}
	}
	return grants
}

func prefixFor(grant workerGrant, worker workerRecord) string {
	if prefix := optionalString(grant.commandPrefix); prefix != "" {
		return prefix
	}
	if worker.manifest != nil && worker.manifest.Namespace != "" {
		return "/" + worker.manifest.Namespace
	}
	return ""
}

func workerCommands(worker workerRecord) []commandSpec {
	if worker.manifest != nil {
		return worker.manifest.Commands
	}
	return nil
}

func (t routeTable) sceneRoutes(scene string) (routes []commandRoute, fallback string, conflicts []routeConflict) {
	claimed := map[string]string{}
	for _, grant := range t.eligible(scene) {
		worker := t.workers[grant.workerID]
		description := optionalString(worker.description)
		if description == "" && worker.manifest != nil {
			description = worker.manifest.Description
		}
		add := func(route commandRoute) {
			winner := claimed[route.Trigger]
			if winner == worker.id || reservedRoute(route.Trigger, scene) {
				return
			}
			if winner != "" {
				conflicts = append(conflicts, routeConflict{Trigger: route.Trigger, Scene: scene, WinnerWorkerID: winner, ShadowedID: worker.id})
				return
			}
			claimed[route.Trigger] = worker.id
			route.WorkerID, route.WorkerName, route.Scenes, route.Priority = worker.id, worker.name, []string{scene}, grant.priority
			routes = append(routes, route)
		}
		if fallback == "" && oneOf(grant.inboundMode, "default", "exclusive") {
			fallback = worker.id
		}
		if prefix := prefixFor(grant, worker); prefix != "" {
			add(commandRoute{Trigger: prefix, Kind: "prefix", Description: firstText(description, worker.name+" 指令组"), Usage: prefix + " <子命令>"})
		}
		if !grant.exposeAliases {
			continue
		}
		for _, spec := range workerCommands(worker) {
			if !commandInScene(&spec, scene) {
				continue
			}
			name := spec.Name
			for _, alias := range append([]string{"/" + name}, spec.Aliases...) {
				add(commandRoute{Trigger: alias, Kind: "alias", CommandName: &name,
					Description: firstText(spec.Description, worker.name+": "+name), Usage: firstText(spec.Usage, alias)})
			}
		}
	}
	return routes, fallback, conflicts
}

func reservedRoute(trigger, scene string) bool {
	return oneOf(trigger, "/help", "/start") || trigger == workerAlertBindCommand && workerAlertScene(scene)
}

func startPrefixesFor(worker workerRecord, scene string) []string {
	if worker.manifest == nil || !commandInScene(findCommand(worker.manifest, "start"), scene) {
		return nil
	}
	return worker.manifest.StartPrefixes
}

func (t routeTable) startOwner(scene, payload string) workerRecord {
	var owner workerRecord
	length := 0
	for _, grant := range t.eligible(scene) {
		worker := t.workers[grant.workerID]
		for _, prefix := range startPrefixesFor(worker, scene) {
			if len(prefix) > length && (strings.HasPrefix(payload, prefix+"_") || strings.HasPrefix(payload, prefix+"-")) {
				owner, length = worker, len(prefix)
			}
		}
	}
	return owner
}

func (t routeTable) preview(platform string, scenes []string) routingPreview {
	preview := routingPreview{Routes: []commandRoute{}, Conflicts: []routeConflict{}, Warnings: []routeWarning{},
		PlatformCommands: []platformCommand{{Command: "help", Description: "查看当前机器人可用指令"}}}
	seenRoutes := map[[3]string]int{}
	seenCommands := map[string]bool{"help": true}
	for _, scene := range scenes {
		if !platformScene(platform, scene) {
			continue
		}
		routes, fallback, conflicts := t.sceneRoutes(scene)
		preview.Conflicts = append(preview.Conflicts, conflicts...)
		if fallback != "" && preview.DefaultWorkerID == nil {
			preview.DefaultWorkerID = &fallback
		}
		for _, route := range routes {
			key := [3]string{route.Trigger, route.WorkerID, route.Kind}
			if index, ok := seenRoutes[key]; ok {
				preview.Routes[index].Scenes = append(preview.Routes[index].Scenes, scene)
				continue
			}
			seenRoutes[key] = len(preview.Routes)
			preview.Routes = append(preview.Routes, route)
			command := strings.TrimLeft(route.Trigger, "/")
			if !seenCommands[command] {
				seenCommands[command] = true
				preview.PlatformCommands = append(preview.PlatformCommands, platformCommand{Command: command, Description: route.Description})
			}
		}
		preview.Warnings = append(preview.Warnings, t.warnings(platform, scene, routes, conflicts)...)
	}
	return preview
}

func (t routeTable) warnings(platform, scene string, routes []commandRoute, conflicts []routeConflict) []routeWarning {
	routed := map[string]bool{}
	for _, route := range routes {
		routed[route.WorkerID] = true
	}
	eligible := t.eligible(scene)
	if platform == "telegram" {
		prefixes := map[string]bool{}
		for _, grant := range eligible {
			for _, prefix := range startPrefixesFor(t.workers[grant.workerID], scene) {
				if !prefixes[prefix] {
					prefixes[prefix], routed[grant.workerID] = true, true
				}
			}
		}
	}
	shadowed := map[string]bool{}
	for _, conflict := range conflicts {
		shadowed[conflict.ShadowedID] = true
	}
	var warnings []routeWarning
	for _, grant := range eligible {
		if grant.inboundMode != "commands" || routed[grant.workerID] {
			continue
		}
		prefix := prefixFor(grant, t.workers[grant.workerID])
		var message string
		switch {
		case shadowed[grant.workerID]:
			message = "配置的前缀或别名在本场景中已被更高优先级 Worker 占用（详见 conflicts），当前无独立可用路由"
		case reservedRoute(prefix, scene) && !grant.exposeAliases:
			message = prefix + " 是网关保留指令，请设置其他 commandPrefix 或开启 exposeAliases"
		case prefix == "" && grant.exposeAliases:
			message = "未配置 commandPrefix / namespace 且当前场景无可暴露别名，该 Worker 无法通过指令触发"
		case prefix == "":
			message = "exposeAliases=false 且未配置有效 commandPrefix / namespace，该 Worker 在此场景下没有任何可用路由"
		default:
			message = "当前场景下没有可命中的指令路由（命令的 scenes 限制排除了当前场景）"
		}
		warnings = append(warnings, routeWarning{Code: "NO_EFFECTIVE_ROUTES", Scene: scene, WorkerID: grant.workerID, Message: message})
	}
	return warnings
}

func splitToken(raw string) (head, rest string) {
	text := jsTrim(raw)
	if index := strings.IndexFunc(text, unicode.IsSpace); index >= 0 {
		return text[:index], jsTrim(text[index:])
	}
	return text, ""
}

func redactTelegramText(raw wireObject, field, entities string) wireObject {
	fields := make(wireObject, 0, len(raw))
	for _, p := range raw {
		if p.name != field && p.name != entities {
			fields = append(fields, p)
		}
	}
	return fields
}

func (t routeTable) redactTelegram(raw wireObject, scene, workerID string, depth int) wireObject {
	if raw == nil {
		return nil
	}
	result := append(wireObject(nil), raw...)
	for _, fields := range [][2]string{{"text", "entities"}, {"caption", "caption_entities"}} {
		head, rest := splitToken(result.text(fields[0]))
		if rest != "" && (startHead.MatchString(head) || strings.HasPrefix(strings.ToLower(head), "/start@")) &&
			t.startOwner(scene, rest).id != workerID {
			result = redactTelegramText(result, fields[0], fields[1])
		}
	}
	if depth >= 8 {
		return redactTelegramText(result, "reply_to_message", "")
	}
	if quote := result.object("reply_to_message"); quote != nil {
		result.set("reply_to_message", t.redactTelegram(quote, scene, workerID, depth+1))
	}
	return result
}

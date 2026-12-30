import { randomUUID } from "node:crypto";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { NormalizedInboundMessage, PlatformCommandEntry } from "../adapters/types.js";
import type { BotRecord, GatewayRepository, GrantRecord, WorkerRecord } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { ReplyTokenSigner } from "../protocol/signing.js";
import {
  normalizeCommandToken,
  VALID_SCENES,
  type CanonicalEventEnvelope,
  type Platform,
  type ReplyTokenPayload,
  type Scene,
  type WorkerCommandSpec,
  type WorkerManifest,
} from "../protocol/types.js";
import type { ReplyCoordinator } from "./reply-coordinator.js";
import type { RequestMonitor, RequestRecord } from "./request-monitor.js";
import type { WorkerClient } from "./worker-client.js";

const REPLY_TOKEN_TTL_MS = 5 * 60 * 1000;
const ALL_SCENES = [...VALID_SCENES];

export interface ResolvedCommandRoute {
  trigger: string;
  kind: "prefix" | "alias";
  workerId: string;
  workerName: string;
  commandName: string | null;
  description: string;
  usage: string;
  scenes: Scene[];
  priority: number;
}

export interface BotRoutingPreview {
  routes: ResolvedCommandRoute[];
  defaultWorkerId: string | null;
  conflicts: Array<{ trigger: string; scene: Scene; winnerWorkerId: string; shadowedWorkerId: string }>;
  warnings: Array<{ code: "NO_EFFECTIVE_ROUTES"; scene: Scene; workerId: string; message: string }>;
  platformCommands: PlatformCommandEntry[];
}

function commandAliasesFor(spec: WorkerCommandSpec): string[] {
  const aliases = new Set<string>([`/${spec.name}`]);
  for (const alias of spec.aliases ?? []) {
    aliases.add(alias.startsWith("/") ? alias.toLowerCase() : `/${alias.toLowerCase()}`);
  }
  return [...aliases];
}

function isCommandAllowedInScene(spec: WorkerCommandSpec | undefined, scene: Scene): boolean {
  if (!spec || !spec.scenes || spec.scenes.length === 0) return true;
  return spec.scenes.includes(scene);
}

const TELEGRAM_START_HEAD = /^\/start(?:@[a-z0-9_]{3,32})?$/i;

/**
 * Shared selector for Telegram `/start <payload>` deep-link Workers declared via `startPrefixes`.
 * Enforces grant enablement/scenes/inboundMode, `exclusive` boundaries, AND command-level `scenes`
 * restrictions on the declared `start` command so deep-links never bypass `scenes: ["c2c"]` on `start`.
 */
export function resolveStartDeeplinkWorker(
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  scene: Scene,
  rest: string,
  platform: Platform,
): WorkerRecord | null {
  if (platform !== "telegram" || !rest) return null;
  const resolvedForStart = resolveSceneRouting(grants, workersById, scene);
  const candidates: Array<{ worker: WorkerRecord; prefix: string; priority: number }> = [];
  for (const grant of grants) {
    if (!grant.enabled || grant.inboundMode === "disabled" || !grant.allowedScenes.includes(scene)) continue;
    if (resolvedForStart.exclusiveWorkerId && resolvedForStart.exclusiveWorkerId !== grant.workerId) continue;
    const worker = workersById.get(grant.workerId);
    if (!worker || !worker.enabled || !worker.endpointUrl || !worker.manifest?.startPrefixes?.length) continue;
    const declaredStart = findDeclaredCommand(worker.manifest, "start");
    if (!isCommandAllowedInScene(declaredStart, scene)) continue;
    for (const p of worker.manifest.startPrefixes) {
      if (rest.startsWith(`${p}_`) || rest.startsWith(`${p}-`)) {
        candidates.push({ worker, prefix: p, priority: grant.priority });
      }
    }
  }
  candidates.sort((a, b) =>
    b.prefix.length - a.prefix.length ||
    a.priority - b.priority ||
    a.worker.id.localeCompare(b.worker.id),
  );
  return candidates[0]?.worker ?? null;
}

/**
 * Deep-link start payloads (`/start <payload>`) may carry account-binding tokens. Direct `/start <payload>`
 * messages are isolated to their `startPrefixes` owner (or local help when unmatched); apply the same
 * isolation to quoted messages inside `event.raw.reply_to_message` (and nested quote chains) so an unrelated
 * recipient Worker cannot read the payload out of a user's reply-to quote.
 * The authorized `startPrefixes` owner itself still receives the verbatim quoted payload.
 */
function sanitizeTelegramRawForRecipient(
  raw: Record<string, unknown>,
  recipient: WorkerRecord,
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  scene: Scene,
): Record<string, unknown> {
  const isAuthorizedForPayload = (text: unknown): boolean => {
    if (typeof text !== "string") return true;
    const { head, rest } = splitFirstToken(text.trim());
    if (!rest || (!TELEGRAM_START_HEAD.test(head.toLowerCase()) && !head.toLowerCase().startsWith("/start@"))) return true;
    const owner = resolveStartDeeplinkWorker(grants, workersById, scene, rest, "telegram");
    return owner?.id === recipient.id;
  };

  const visit = (msg: Record<string, unknown>, depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...msg };
    if (depth >= 8) {
      delete out.reply_to_message;
      return out;
    }
    if (!isAuthorizedForPayload(msg.text)) {
      delete out.text;
      delete out.entities;
    }
    if (!isAuthorizedForPayload(msg.caption)) {
      delete out.caption;
      delete out.caption_entities;
    }
    const quoted = msg.reply_to_message;
    if (quoted && typeof quoted === "object" && !Array.isArray(quoted)) {
      out.reply_to_message = visit(quoted as Record<string, unknown>, depth + 1);
    }
    return out;
  };

  return visit(raw, 0);
}

/**
 * Find a declared manifest command by canonical name OR by one of its declared aliases.
 * Allows callers to enforce scene restrictions on both `/ops bind` and `/ops <alias>`.
 */
export function findDeclaredCommand(
  manifest: WorkerManifest | null | undefined,
  token: string,
): WorkerCommandSpec | undefined {
  if (!manifest) return undefined;
  const normalized = normalizeCommandToken(token);
  if (!normalized) return undefined;
  const exact = manifest.commands.find((c) => c.name === normalized);
  if (exact) return exact;
  const slash = `/${normalized}`;
  return manifest.commands.find(
    (c) => (c.aliases ?? []).some((a) => a.toLowerCase() === slash),
  );
}

const RESERVED_PREFIXES = new Set(["/help", "/start"]);

function workerWinsAnyStartPrefix(
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  scene: Scene,
  worker: WorkerRecord,
): boolean {
  const resolvedForStart = resolveSceneRouting(grants, workersById, scene);
  const eligible = grants.filter((g) => {
    if (!g.enabled || g.inboundMode === "disabled" || !g.allowedScenes.includes(scene)) return false;
    if (resolvedForStart.exclusiveWorkerId && resolvedForStart.exclusiveWorkerId !== g.workerId) return false;
    const w = workersById.get(g.workerId);
    if (!w || !w.enabled || !w.endpointUrl || !w.manifest?.startPrefixes?.length) return false;
    return isCommandAllowedInScene(findDeclaredCommand(w.manifest, "start"), scene);
  });
  for (const prefix of worker.manifest?.startPrefixes ?? []) {
    const owners: Array<{ workerId: string; priority: number }> = [];
    for (const g of eligible) {
      if (g.workerId === worker.id || workersById.get(g.workerId)?.manifest?.startPrefixes?.includes(prefix)) {
        owners.push({ workerId: g.workerId, priority: g.priority });
      }
    }
    owners.sort((a, b) => a.priority - b.priority || a.workerId.localeCompare(b.workerId));
    if (owners[0]?.workerId === worker.id) return true;
  }
  return false;
}

function resolveSceneRouting(
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  scene: Scene,
  platform?: Platform,
): {
  routes: ResolvedCommandRoute[];
  defaultWorkerId: string | null;
  exclusiveWorkerId: string | null;
  conflicts: BotRoutingPreview["conflicts"];
  warnings: BotRoutingPreview["warnings"];
} {
  const candidates = [...grants]
    .filter((grant) => {
      if (!grant.enabled || grant.inboundMode === "disabled" || !grant.allowedScenes.includes(scene)) return false;
      const worker = workersById.get(grant.workerId);
      return Boolean(worker && worker.enabled && worker.endpointUrl);
    })
    .sort((a, b) => a.priority - b.priority || a.workerId.localeCompare(b.workerId));

  // Exclusive mode wins the entire scene: competing grants are shadowed in this scene.
  const exclusiveGrant = candidates.find((grant) => grant.inboundMode === "exclusive");
  const activeGrants = exclusiveGrant ? [exclusiveGrant] : candidates;

  const routes: ResolvedCommandRoute[] = [];
  const claimed = new Map<string, string>();
  const conflicts: BotRoutingPreview["conflicts"] = [];
  const warnings: BotRoutingPreview["warnings"] = [];
  let defaultWorkerId: string | null = exclusiveGrant ? exclusiveGrant.workerId : null;

  for (const grant of activeGrants) {
    const worker = workersById.get(grant.workerId)!;
    if (grant.inboundMode === "default" && !defaultWorkerId) {
      defaultWorkerId = worker.id;
    }

    const prefix = grant.commandPrefix || (worker.manifest?.namespace ? `/${worker.manifest.namespace}` : null);
    if (prefix && !RESERVED_PREFIXES.has(prefix)) {
      const winner = claimed.get(prefix);
      if (winner && winner !== worker.id) {
        conflicts.push({ trigger: prefix, scene, winnerWorkerId: winner, shadowedWorkerId: worker.id });
      } else if (!winner) {
        claimed.set(prefix, worker.id);
        routes.push({
          trigger: prefix,
          kind: "prefix",
          workerId: worker.id,
          workerName: worker.name,
          commandName: null,
          description: worker.description || worker.manifest?.description || `${worker.name} 指令组`,
          usage: `${prefix} <子命令>`,
          scenes: [scene],
          priority: grant.priority,
        });
      }
    }

    if (grant.exposeAliases && worker.manifest?.commands?.length) {
      for (const spec of worker.manifest.commands) {
        if (!isCommandAllowedInScene(spec, scene)) continue;
        for (const alias of commandAliasesFor(spec)) {
          if (alias === "/help" || alias === "/start") continue;
          const winner = claimed.get(alias);
          if (winner && winner !== worker.id) {
            conflicts.push({ trigger: alias, scene, winnerWorkerId: winner, shadowedWorkerId: worker.id });
            continue;
          }
          if (winner === worker.id) continue;
          claimed.set(alias, worker.id);
          routes.push({
            trigger: alias,
            kind: "alias",
            workerId: worker.id,
            workerName: worker.name,
            commandName: spec.name,
            description: spec.description || `${worker.name}: ${spec.name}`,
            usage: spec.usage || alias,
            scenes: [scene],
            priority: grant.priority,
          });
        }
      }
    }
  }

  // Surface grants that cannot be triggered by any command in this scene (excluding
  // intentional shadowing by an `exclusive` grant; priority-shadowed grants are described by `conflicts`).
  for (const grant of activeGrants) {
    if (grant.inboundMode !== "commands") continue;
    if (exclusiveGrant && exclusiveGrant.workerId !== grant.workerId) continue;
    const worker = workersById.get(grant.workerId)!;
    const hasRoute = routes.some((route) => route.workerId === worker.id);
    if (hasRoute) continue;

    // Deep-link-only Workers (Telegram `/start <prefix>_...` via startPrefixes) DO have a reachable
    // entry point in this scene when `start` is allowed in this scene AND the Worker can win at least
    // one of its declared `startPrefixes` (not fully shadowed by a higher-priority / lower-id competitor).
    if (
      platform === "telegram" &&
      worker.manifest?.startPrefixes?.length &&
      isCommandAllowedInScene(findDeclaredCommand(worker.manifest, "start"), scene) &&
      workerWinsAnyStartPrefix(grants, workersById, scene, worker)
    ) {
      continue;
    }

    const prefix = grant.commandPrefix || (worker.manifest?.namespace ? `/${worker.manifest.namespace}` : null);
    const shadowedByConflict = conflicts.some((c) => c.scene === scene && c.shadowedWorkerId === worker.id);

    let message: string;
    if (shadowedByConflict) {
      message = "配置的前缀或别名在本场景中已被更高优先级 Worker 占用（详见 conflicts），当前无独立可用路由";
    } else if (prefix && RESERVED_PREFIXES.has(prefix) && !grant.exposeAliases) {
      message = `${prefix} 是网关保留指令（帮助菜单），无法作为触发前缀；请设置其他 commandPrefix 或开启 exposeAliases`;
    } else if (!prefix) {
      message = grant.exposeAliases
        ? "未配置 commandPrefix / namespace 且当前场景无可暴露别名，该 Worker 无法通过指令触发"
        : "exposeAliases=false 且未配置有效 commandPrefix / namespace，该 Worker 在此场景下没有任何可用路由";
    } else {
      message = "当前场景下没有可命中的指令路由（命令的 scenes 限制排除了当前场景）";
    }

    warnings.push({ code: "NO_EFFECTIVE_ROUTES", scene, workerId: worker.id, message });
  }

  return {
    routes,
    defaultWorkerId,
    exclusiveWorkerId: exclusiveGrant?.workerId ?? null,
    conflicts,
    warnings,
  };
}

/**
 * Compute deterministic visible command table for a bot given its grants and workers.
 * Resolves each scene independently so disjoint c2c/group routes never report false conflicts.
 */
export function resolveBotRouting(
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  sceneFilter?: Scene,
  platform?: Platform,
): BotRoutingPreview {
  const scenesToResolve = (sceneFilter ? [sceneFilter] : ALL_SCENES).filter((scene) => platform !== "telegram" || scene !== "channelDm");
  const mergedRoutes = new Map<string, ResolvedCommandRoute>();
  const conflicts: BotRoutingPreview["conflicts"] = [];
  const warnings: BotRoutingPreview["warnings"] = [];
  let defaultWorkerId: string | null = null;

  for (const scene of scenesToResolve) {
    const resolved = resolveSceneRouting(grants, workersById, scene, platform);
    if (!defaultWorkerId && resolved.defaultWorkerId) {
      defaultWorkerId = resolved.defaultWorkerId;
    }
    conflicts.push(...resolved.conflicts);
    warnings.push(...resolved.warnings);
    for (const route of resolved.routes) {
      const key = `${route.trigger}:${route.workerId}:${route.kind}`;
      const existing = mergedRoutes.get(key);
      if (existing) {
        for (const s of route.scenes) {
          if (!existing.scenes.includes(s)) existing.scenes.push(s);
        }
      } else {
        mergedRoutes.set(key, { ...route, scenes: [...route.scenes] });
      }
    }
  }

  const routes = [...mergedRoutes.values()];
  const platformCommands: PlatformCommandEntry[] = [
    { command: "help", description: "查看当前机器人可用指令" },
  ];
  const seenCmd = new Set<string>(["help"]);
  for (const route of routes) {
    const cmd = route.trigger.replace(/^\/+/, "");
    if (seenCmd.has(cmd)) continue;
    seenCmd.add(cmd);
    platformCommands.push({
      command: cmd,
      description: route.description,
    });
  }

  return { routes, defaultWorkerId, conflicts, warnings, platformCommands };
}

function splitFirstToken(text: string): { head: string; rest: string } {
  const trimmed = text.trim();
  if (!trimmed) return { head: "", rest: "" };
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  return { head: match?.[1] ?? "", rest: (match?.[2] ?? "").trim() };
}

function buildWorkerHelpText(
  worker: WorkerRecord,
  winningPrefix: string | null,
  winningAliasesForCommand: Map<string, string[]>,
  scene: Scene,
): string {
  const lines: string[] = [`${worker.name}${worker.description ? ` — ${worker.description}` : ""}`];
  const visible = (worker.manifest?.commands ?? []).filter((c) => isCommandAllowedInScene(c, scene));
  if (visible.length === 0) {
    lines.push("（该服务未声明当前场景子命令）");
    return lines.join("\n");
  }
  for (const cmd of visible) {
    const forms: string[] = [];
    if (winningPrefix) forms.push(`${winningPrefix} ${cmd.name}`);
    for (const alias of winningAliasesForCommand.get(cmd.name) ?? []) {
      if (!forms.includes(alias)) forms.push(alias);
    }
    if (forms.length === 0) continue;
    lines.push(`${forms.join(" / ")}${cmd.description ? `  ${cmd.description}` : ""}`);
  }
  return lines.join("\n");
}

function buildBotHelpText(
  bot: BotRecord,
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  scene: Scene,
): string {
  const resolved = resolveSceneRouting(grants, workersById, scene);
  const winningPrefixByWorker = new Map<string, string>();
  const winningAliasesByWorkerCmd = new Map<string, string[]>();

  for (const route of resolved.routes) {
    if (route.kind === "prefix") {
      winningPrefixByWorker.set(route.workerId, route.trigger);
    } else if (route.commandName) {
      const k = `${route.workerId}:${route.commandName}`;
      const list = winningAliasesByWorkerCmd.get(k) ?? [];
      list.push(route.trigger);
      winningAliasesByWorkerCmd.set(k, list);
    }
  }

  const orderedGrants = [...grants]
    .filter((grant) => {
      if (!grant.enabled || grant.inboundMode === "disabled" || !grant.allowedScenes.includes(scene)) return false;
      if (resolved.exclusiveWorkerId && grant.workerId !== resolved.exclusiveWorkerId) return false;
      const worker = workersById.get(grant.workerId);
      return Boolean(worker && worker.enabled && worker.endpointUrl);
    })
    .sort((a, b) => a.priority - b.priority || a.workerId.localeCompare(b.workerId));

  const sections: string[] = [];
  for (const grant of orderedGrants) {
    const worker = workersById.get(grant.workerId)!;
    const prefix = winningPrefixByWorker.get(worker.id) ?? null;
    const cmds = (worker.manifest?.commands ?? []).filter((cmd) => isCommandAllowedInScene(cmd, scene));
    const lines: string[] = [];

    if (cmds.length > 0) {
      for (const cmd of cmds) {
        const aliases = winningAliasesByWorkerCmd.get(`${worker.id}:${cmd.name}`) ?? [];
        let display = "";
        if (aliases.length > 0) {
          display = cmd.usage && aliases.some((a) => cmd.usage!.toLowerCase().startsWith(a))
            ? cmd.usage
            : aliases[0];
        } else if (prefix) {
          display = `${prefix} ${cmd.name}`;
        }
        if (display) {
          lines.push(`  ${display}${cmd.description ? ` — ${cmd.description}` : ""}`);
        }
      }
    } else if (prefix) {
      lines.push(`  ${prefix} <参数>`);
    }

    if (lines.length === 0 && resolved.defaultWorkerId === worker.id) {
      lines.push("  （直接发送消息即可交互）");
    }
    if (lines.length > 0) {
      sections.push([`【${worker.name}】${worker.description ? ` ${worker.description}` : ""}`, ...lines].join("\n"));
    }
  }

  if (sections.length === 0) {
    return `${bot.label || bot.id} 当前暂未开放任何可用功能。`;
  }
  return [`${bot.label || bot.id} 可用指令：`, "", ...sections].join("\n");
}

export class GatewayRouter {
  constructor(
    private readonly deps: {
      repo: GatewayRepository;
      adapters: AdapterRegistry;
      mediaStore: MediaStore;
      workerClient: WorkerClient;
      requestMonitor: RequestMonitor;
      replyCoordinator: ReplyCoordinator;
      replySigner: ReplyTokenSigner;
      publicBaseUrl: string | null;
    },
  ) {}

  getRoutingPreview(botId: string, scene?: Scene): BotRoutingPreview {
    const grants = this.deps.repo.listGrantsForBot(botId);
    const workersById = new Map<string, WorkerRecord>();
    for (const grant of grants) {
      const worker = this.deps.repo.getWorker(grant.workerId);
      if (worker) workersById.set(worker.id, worker);
    }
    return resolveBotRouting(grants, workersById, scene, this.deps.repo.getBot(botId)?.platform);
  }

  handleInboundMessage(bot: BotRecord, inbound: NormalizedInboundMessage): Promise<void> {
    return this.deps.requestMonitor.observe({
      kind: "routing", operation: inbound.type ?? "message.created", botId: bot.id, platform: bot.platform, scene: inbound.scene,
    }, (record) => this.routeInboundMessage(bot, inbound, record));
  }

  private async routeInboundMessage(bot: BotRecord, inbound: NormalizedInboundMessage, record: RequestRecord): Promise<void> {
    const grants = this.deps.repo.listGrantsForBot(bot.id);
    const workersById = new Map<string, WorkerRecord>();
    for (const grant of grants) {
      const worker = this.deps.repo.getWorker(grant.workerId);
      if (worker) workersById.set(worker.id, worker);
    }

    const eventType = inbound.type;
    if (eventType && eventType !== "message.created") {
      const interaction = inbound.interaction;
      const bound = interaction?.data.startsWith("gwcb_")
        ? this.deps.repo.getCallbackRoute({ botId: bot.id, scene: inbound.scene, conversationId: inbound.conversationId,
          token: interaction.data, threadId: inbound.threadId, messageId: inbound.messageId })
        : undefined;
      const eligible = grants.filter((item) => item.enabled && item.inboundMode !== "disabled" && item.allowedScenes.includes(inbound.scene) &&
        workersById.get(item.workerId)?.enabled && workersById.get(item.workerId)?.endpointUrl);
      const exclusive = eligible.find((item) => item.inboundMode === "exclusive");
      const grant = bound ? eligible.find((item) => item.workerId === bound.workerId && (!exclusive || exclusive.workerId === item.workerId))
        : (exclusive ? [exclusive] : eligible).find((item) => workersById.get(item.workerId)?.manifest?.events?.includes(eventType));
      const worker = grant && workersById.get(grant.workerId);
      if ((interaction?.data.startsWith("gwcb_") && !bound) || !grant?.enabled || grant.inboundMode === "disabled" ||
        !grant.allowedScenes.includes(inbound.scene) || !worker?.enabled || !worker.endpointUrl) {
        record.code = "ROUTE_NO_WORKER";
        record.outcome = "skipped";
        return;
      }
      if (bound && interaction) inbound = { ...inbound, interaction: { ...interaction, data: bound.data } };
      if (bot.platform === "telegram" && eventType === "message.edited") {
        const { head, rest } = splitFirstToken(inbound.text);
        if (rest && /^\/start(?:@\S*)?$/i.test(head)) {
          const raw = { ...inbound.raw };
          delete raw.text;
          delete raw.entities;
          delete raw.caption;
          delete raw.caption_entities;
          inbound = { ...inbound, text: head, raw };
        }
      }
      record.code = "ROUTE_EVENT";
      await this.dispatch(bot, inbound, record, worker, null, grants, workersById);
      return;
    }

    const sendDirectText = async (text: string) => {
      if (inbound.replyExpiresAt !== undefined && inbound.replyExpiresAt <= Date.now()) return;
      await this.deps.adapters.sendMessage(
        bot,
        {
          scene: inbound.scene,
          conversationId: inbound.conversationId,
          replyToMessageId: inbound.messageId,
          msgSeq: 1,
          ...(inbound.threadId !== undefined ? { threadId: inbound.threadId } : {}),
        },
        { type: "text", text },
        {
          publicBaseUrl: this.deps.publicBaseUrl,
          mediaStore: this.deps.mediaStore,
        },
      );
    };

    const { head, rest } = splitFirstToken(inbound.text);
    const lowerHead = head.toLowerCase();
    // Accept bare `/start` or properly formed `/start@<username>` only.
    // Malformed addresses like `/start@` or `/start@OtherBot!` must never leak payload to fallback Workers.
    const isWellFormedStart = TELEGRAM_START_HEAD.test(lowerHead);
    const isMalformedStart = lowerHead.startsWith("/start@") && !isWellFormedStart;

    const deeplinkWorker = isWellFormedStart
      ? resolveStartDeeplinkWorker(grants, workersById, inbound.scene, rest, bot.platform)
      : null;

    const isTelegramStartForm = bot.platform === "telegram" && (isWellFormedStart || isMalformedStart);

    // Pure non-text messages (video, voice, sticker, quoted msg_elements without text, etc.) have empty `text`:
    // they cannot match command routes or help; deliver directly to the scene's `default`/`exclusive` Worker
    // (`command: null`) and silently drop if none is configured (never reply with "unrecognized command" spam).
    const isNonTextContentMessage = !inbound.text.trim() && !lowerHead;

    if (lowerHead === "/help" || lowerHead === "help" || ((lowerHead === "/start" || isTelegramStartForm) && !deeplinkWorker)) {
      record.code = "ROUTE_BOT_HELP";
      await sendDirectText(buildBotHelpText(bot, grants, workersById, inbound.scene));
      return;
    }

    const resolved = resolveSceneRouting(grants, workersById, inbound.scene);
    const matched = deeplinkWorker ? undefined : resolved.routes.find((route) => route.trigger === lowerHead);

    let targetWorker: WorkerRecord | null = null;
    let command: CanonicalEventEnvelope["event"]["command"] = null;

    if (deeplinkWorker) {
      targetWorker = deeplinkWorker;
      command = {
        name: "start",
        args: rest ? rest.split(/\s+/) : [],
        rawArgs: rest,
        matchedRoute: "/start",
      };
    } else if (matched) {
      targetWorker = workersById.get(matched.workerId) ?? null;
      if (matched.kind === "prefix") {
        const sub = splitFirstToken(rest);
        const subName = normalizeCommandToken(sub.head);
        if (!subName || subName === "help") {
          if (targetWorker) {
            record.code = "ROUTE_WORKER_HELP";
            record.workerId = targetWorker.id;
            const winningAliases = new Map<string, string[]>();
            for (const r of resolved.routes) {
              if (r.workerId === targetWorker.id && r.kind === "alias" && r.commandName) {
                const list = winningAliases.get(r.commandName) ?? [];
                list.push(r.trigger);
                winningAliases.set(r.commandName, list);
              }
            }
            await sendDirectText(buildWorkerHelpText(targetWorker, matched.trigger, winningAliases, inbound.scene));
          }
          return;
        }
        // Resolve aliases to canonical command names and enforce scene constraints
        // uniformly on `/ops <name>` and `/ops <alias>`.
        const declared = findDeclaredCommand(targetWorker?.manifest, subName);
        if (declared && !isCommandAllowedInScene(declared, inbound.scene)) {
          record.code = "ROUTE_SCENE_BLOCKED";
          record.outcome = "skipped";
          if (inbound.scene === "c2c") {
            await sendDirectText(`指令 ${matched.trigger} ${subName} 不支持在当前场景使用。`);
          }
          return;
        }
        const rawArgs = sub.rest;
        command = {
          name: declared ? declared.name : subName,
          args: rawArgs ? rawArgs.split(/\s+/) : [],
          rawArgs,
          matchedRoute: matched.trigger,
        };
      } else {
        command = {
          name: matched.commandName!,
          args: rest ? rest.split(/\s+/) : [],
          rawArgs: rest,
          matchedRoute: matched.trigger,
        };
      }
    } else if (isNonTextContentMessage) {
      // Pure non-text content: deliver to default/exclusive Worker (`command: null`), silently drop if none.
      targetWorker = resolved.defaultWorkerId ? (workersById.get(resolved.defaultWorkerId) ?? null) : null;
      if (!targetWorker || !targetWorker.enabled || !targetWorker.endpointUrl) {
        record.code = "ROUTE_NO_WORKER";
        record.outcome = "skipped";
        return;
      }
      command = null;
    } else if (resolved.defaultWorkerId) {
      targetWorker = workersById.get(resolved.defaultWorkerId) ?? null;
      const fallbackGrant = targetWorker
        ? grants.find((g) => g.workerId === targetWorker?.id)
        : undefined;
      if (lowerHead.startsWith("/")) {
        const parsedName = normalizeCommandToken(lowerHead);
        if (parsedName) {
          // With exposeAliases=false, declared top-level commands/aliases are only reachable via
          // commandPrefix; never let the default/exclusive fallback resurrect them.
          if (fallbackGrant?.exposeAliases === false && findDeclaredCommand(targetWorker?.manifest, parsedName)) {
            record.code = "ROUTE_ALIAS_DISABLED";
            record.outcome = "skipped";
            if (inbound.scene === "c2c") {
              await sendDirectText("未识别的指令。发送 /help 查看当前机器人可用的命令。");
            }
            return;
          }
          // Enforce declared command scene constraints when falling back to a default/exclusive worker.
          const declared = findDeclaredCommand(targetWorker?.manifest, parsedName);
          if (declared && !isCommandAllowedInScene(declared, inbound.scene)) {
            record.code = "ROUTE_SCENE_BLOCKED";
            record.outcome = "skipped";
            if (inbound.scene === "c2c") {
              await sendDirectText(`指令 /${parsedName} 不支持在当前场景使用。`);
            }
            return;
          }
          command = {
            name: declared ? declared.name : parsedName,
            args: rest ? rest.split(/\s+/) : [],
            rawArgs: rest,
            matchedRoute: "*",
          };
        }
      }
    }

    if (!targetWorker || !targetWorker.enabled || !targetWorker.endpointUrl) {
      record.code = "ROUTE_NO_WORKER";
      record.outcome = "skipped";
      if (inbound.scene === "c2c") {
        await sendDirectText("未识别的指令。发送 /help 查看当前机器人可用的命令。");
      }
      return;
    }

    record.code = deeplinkWorker ? "ROUTE_START_LINK"
      : matched?.kind === "prefix" ? "ROUTE_PREFIX"
        : matched ? "ROUTE_ALIAS"
          : resolved.exclusiveWorkerId === targetWorker.id ? "ROUTE_EXCLUSIVE" : "ROUTE_DEFAULT";
    await this.dispatch(bot, inbound, record, targetWorker, command, grants, workersById);
  }

  private async dispatch(
    bot: BotRecord,
    inbound: NormalizedInboundMessage,
    record: RequestRecord,
    targetWorker: WorkerRecord,
    command: CanonicalEventEnvelope["event"]["command"],
    grants: GrantRecord[],
    workersById: Map<string, WorkerRecord>,
  ): Promise<void> {
    record.workerId = targetWorker.id;
    if (command) record.command = findDeclaredCommand(targetWorker.manifest, command.name)?.name;
    const now = Date.now();
    const replyWindowExpired = inbound.replyExpiresAt !== undefined && inbound.replyExpiresAt <= now;
    const canReply = inbound.canReply !== false && !replyWindowExpired;
    const localExpiry = now + (inbound.replyTtlMs ?? REPLY_TOKEN_TTL_MS);
    const expiresAt = canReply && inbound.replyExpiresAt !== undefined
      ? Math.min(now + 60 * 60_000, inbound.replyExpiresAt) : localExpiry;
    const replyContextId = inbound.platformEventId ?? (inbound.interaction || inbound.type === "message.edited" ? inbound.eventId : inbound.messageId);
    const sessionId = `${bot.id}:${inbound.scene}:${inbound.conversationId}:${replyContextId}`;
    const fileIds = [...new Set(inbound.attachments.flatMap((attachment) => attachment.fileId ? [attachment.fileId] : []))];
    const replyPayload: ReplyTokenPayload = {
      v: 1,
      sessionId,
      botId: bot.id,
      platform: bot.platform,
      workerId: targetWorker.id,
      scene: inbound.scene,
      conversationId: inbound.conversationId,
      senderId: inbound.sender.id,
      replyToMessageId: inbound.messageId,
      ...(inbound.platformEventId ? { platformEventId: inbound.platformEventId } : {}),
      ...(inbound.privateReplyUserId ? { privateReplyUserId: inbound.privateReplyUserId } : {}),
      ...(fileIds.length ? { fileIds } : {}),
      ...(!canReply ? { canReply: false as const } : {}),
      exp: expiresAt,
      maxMessages: inbound.maxReplyMessages,
      traceId: record.traceId,
      ...(inbound.threadId !== undefined ? { threadId: inbound.threadId } : {}),
    };

    // Pre-register the reply session before calling the worker so a fast async callback
    // racing ahead of the HTTP 202 response can cleanly suppress any pendingNotice.
    if (canReply) this.deps.replyCoordinator.ensureSession(replyPayload);

    const replyToken = this.deps.replySigner.sign(replyPayload);
    const replyEndpoint = this.deps.publicBaseUrl
      ? `${this.deps.publicBaseUrl}/v1/replies`
      : "/v1/replies";

    const envelope: CanonicalEventEnvelope = {
      version: 1,
      deliveryId: inbound.eventId || randomUUID(),
      timestamp: new Date(now).toISOString(),
      bot: { id: bot.id, platform: bot.platform },
      event: {
        type: inbound.type ?? "message.created",
        ...(inbound.platformEvent ? { platformEvent: inbound.platformEvent } : {}),
        ...(inbound.interaction ? { interaction: inbound.interaction } : {}),
        scene: inbound.scene,
        messageId: inbound.messageId,
        sender: inbound.sender,
        conversation: {
          id: inbound.conversationId,
          ...(inbound.threadId !== undefined ? { threadId: inbound.threadId } : {}),
        },
        text: inbound.text,
        command,
        attachments: inbound.attachments,
        ...(inbound.mentions && inbound.mentions.length > 0 ? { mentions: inbound.mentions } : {}),
        ...(inbound.replyTo ? { replyTo: inbound.replyTo } : {}),
        ...(inbound.raw
          ? {
              raw:
                bot.platform === "telegram"
                  ? sanitizeTelegramRawForRecipient(inbound.raw, targetWorker, grants, workersById, inbound.scene)
                  : inbound.raw,
            }
          : {}),
      },
      reply: {
        endpoint: replyEndpoint,
        token: replyToken,
        expiresAt: new Date(expiresAt).toISOString(),
        maxMessages: inbound.maxReplyMessages,
        ...(!canReply ? { canReply: false as const } : {}),
      },
    };

    const canDeliverReplyNow = (): boolean => {
      const freshBot = this.deps.repo.getBot(bot.id);
      const freshGrant = this.deps.repo.getGrant(bot.id, targetWorker.id);
      return Boolean(
        freshBot && freshBot.enabled &&
        freshGrant && freshGrant.enabled &&
        freshGrant.inboundMode !== "disabled" &&
        freshGrant.allowedScenes.includes(inbound.scene),
      );
    };

    try {
      const outcome = await this.deps.workerClient.dispatchEvent(targetWorker, envelope);
      if (outcome.action === "ignore") return;
      if (!canReply) return;
      if (outcome.action === "reply") {
        for (const msg of outcome.messages) {
          if (!canDeliverReplyNow()) {
            record.code = "ROUTE_GRANT_CHANGED";
            record.outcome = "skipped";
            console.warn(`[gateway] skipping reply for bot "${bot.id}" worker "${targetWorker.id}": grant/scene no longer permitted`);
            break;
          }
          await this.deps.replyCoordinator.sendReply(bot, replyPayload, msg, outcome.delivery);
        }
        return;
      }
      if (outcome.action === "defer" && outcome.pendingNotice) {
        if (!canDeliverReplyNow()) {
          record.code = "ROUTE_GRANT_CHANGED";
          record.outcome = "skipped";
          return;
        }
        this.deps.replyCoordinator.schedulePendingNotice(
          bot,
          replyPayload,
          outcome.pendingNotice.delayMs,
          outcome.pendingNotice.message,
        );
      }
    } catch (error) {
      record.outcome = "error";
      record.code = "ROUTE_DELIVERY_FAILED";
      console.error(`[gateway] dispatch to worker "${targetWorker.id}" failed:`, error);
      // Enqueue onto the session's serial queue: at actual execution time it re-checks whether a real reply
      // already succeeded, is still in flight, or ended with unknown/throttled state (timeout / 5xx / 429 / 202).
      if (canReply && inbound.scene === "c2c" && (!inbound.type || inbound.type === "message.created")) {
        await this.deps.replyCoordinator.enqueueFailureNotice(bot, replyPayload, {
          type: "text",
          text: `服务「${targetWorker.name}」暂时不可用，请稍后重试。`,
        }).catch(() => {});
      }
    }
  }
}

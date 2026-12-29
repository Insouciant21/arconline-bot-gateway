import { randomUUID } from "node:crypto";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { NormalizedInboundMessage, PlatformCommandEntry } from "../adapters/types.js";
import type { BotRecord, GatewayRepository, GrantRecord, WorkerRecord } from "../db/repositories.js";
import type { MediaStore } from "../media/store.js";
import type { ReplyTokenSigner } from "../protocol/signing.js";
import {
  normalizeCommandToken,
  type CanonicalEventEnvelope,
  type ReplyTokenPayload,
  type Scene,
  type WorkerCommandSpec,
} from "../protocol/types.js";
import type { ReplyCoordinator } from "./reply-coordinator.js";
import type { WorkerClient } from "./worker-client.js";

const REPLY_TOKEN_TTL_MS = 5 * 60 * 1000;
const ALL_SCENES: Scene[] = ["c2c", "group"];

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

function resolveSceneRouting(
  grants: GrantRecord[],
  workersById: Map<string, WorkerRecord>,
  scene: Scene,
): {
  routes: ResolvedCommandRoute[];
  defaultWorkerId: string | null;
  exclusiveWorkerId: string | null;
  conflicts: BotRoutingPreview["conflicts"];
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
  let defaultWorkerId: string | null = exclusiveGrant ? exclusiveGrant.workerId : null;

  for (const grant of activeGrants) {
    const worker = workersById.get(grant.workerId)!;
    if (grant.inboundMode === "default" && !defaultWorkerId) {
      defaultWorkerId = worker.id;
    }

    const prefix = grant.commandPrefix || (worker.manifest?.namespace ? `/${worker.manifest.namespace}` : null);
    if (prefix) {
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

  return {
    routes,
    defaultWorkerId,
    exclusiveWorkerId: exclusiveGrant?.workerId ?? null,
    conflicts,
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
): BotRoutingPreview {
  const scenesToResolve = sceneFilter ? [sceneFilter] : ALL_SCENES;
  const mergedRoutes = new Map<string, ResolvedCommandRoute>();
  const conflicts: BotRoutingPreview["conflicts"] = [];
  let defaultWorkerId: string | null = null;

  for (const scene of scenesToResolve) {
    const resolved = resolveSceneRouting(grants, workersById, scene);
    if (!defaultWorkerId && resolved.defaultWorkerId) {
      defaultWorkerId = resolved.defaultWorkerId;
    }
    conflicts.push(...resolved.conflicts);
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

  return { routes, defaultWorkerId, conflicts, platformCommands };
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
    return resolveBotRouting(grants, workersById, scene);
  }

  async handleInboundMessage(bot: BotRecord, inbound: NormalizedInboundMessage): Promise<void> {
    const grants = this.deps.repo.listGrantsForBot(bot.id);
    const workersById = new Map<string, WorkerRecord>();
    for (const grant of grants) {
      const worker = this.deps.repo.getWorker(grant.workerId);
      if (worker) workersById.set(worker.id, worker);
    }

    const sendDirectText = async (text: string) => {
      const adapter = this.deps.adapters.get(bot.platform);
      await adapter.sendMessage(
        bot,
        {
          scene: inbound.scene,
          conversationId: inbound.conversationId,
          replyToMessageId: inbound.messageId,
          msgSeq: 1,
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

    if (lowerHead === "/help" || lowerHead === "help" || lowerHead === "/start") {
      await sendDirectText(buildBotHelpText(bot, grants, workersById, inbound.scene));
      return;
    }

    const resolved = resolveSceneRouting(grants, workersById, inbound.scene);
    const matched = resolved.routes.find((route) => route.trigger === lowerHead);

    let targetWorker: WorkerRecord | null = null;
    let command: CanonicalEventEnvelope["event"]["command"] = null;

    if (matched) {
      targetWorker = workersById.get(matched.workerId) ?? null;
      if (matched.kind === "prefix") {
        const sub = splitFirstToken(rest);
        const subName = normalizeCommandToken(sub.head);
        if (!subName || subName === "help") {
          if (targetWorker) {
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
        // Enforce declared command scene constraints on prefixed commands too.
        const declared = targetWorker?.manifest?.commands.find((c) => c.name === subName);
        if (declared && !isCommandAllowedInScene(declared, inbound.scene)) {
          if (inbound.scene === "c2c") {
            await sendDirectText(`指令 ${matched.trigger} ${subName} 不支持在当前场景使用。`);
          }
          return;
        }
        const rawArgs = sub.rest;
        command = {
          name: subName,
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
    } else if (resolved.defaultWorkerId) {
      targetWorker = workersById.get(resolved.defaultWorkerId) ?? null;
      if (lowerHead.startsWith("/")) {
        const parsedName = normalizeCommandToken(lowerHead);
        if (parsedName) {
          // Enforce declared command scene constraints when falling back to a default/exclusive worker.
          const declared = targetWorker?.manifest?.commands.find(
            (c) => c.name === parsedName || commandAliasesFor(c).includes(`/${parsedName}`),
          );
          if (declared && !isCommandAllowedInScene(declared, inbound.scene)) {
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
      if (inbound.scene === "c2c") {
        await sendDirectText("未识别的指令。发送 /help 查看当前机器人可用的命令。");
      }
      return;
    }

    const now = Date.now();
    const expiresAt = now + REPLY_TOKEN_TTL_MS;
    const sessionId = `${bot.id}:${inbound.scene}:${inbound.conversationId}:${inbound.messageId}`;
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
      exp: expiresAt,
      maxMessages: inbound.maxReplyMessages,
    };

    // Pre-register the reply session before calling the worker so a fast async callback
    // racing ahead of the HTTP 202 response can cleanly suppress any pendingNotice.
    this.deps.replyCoordinator.ensureSession(replyPayload);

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
        type: "message.created",
        scene: inbound.scene,
        messageId: inbound.messageId,
        sender: inbound.sender,
        conversation: { id: inbound.conversationId },
        text: inbound.text,
        command,
        attachments: inbound.attachments,
      },
      reply: {
        endpoint: replyEndpoint,
        token: replyToken,
        expiresAt: new Date(expiresAt).toISOString(),
        maxMessages: inbound.maxReplyMessages,
      },
    };

    try {
      const outcome = await this.deps.workerClient.dispatchEvent(targetWorker, envelope);
      if (outcome.action === "ignore") return;
      if (outcome.action === "reply") {
        for (const msg of outcome.messages) {
          await this.deps.replyCoordinator.sendReply(bot, replyPayload, msg);
        }
        return;
      }
      if (outcome.action === "defer" && outcome.pendingNotice) {
        this.deps.replyCoordinator.schedulePendingNotice(
          bot,
          replyPayload,
          outcome.pendingNotice.delayMs,
          outcome.pendingNotice.message,
        );
      }
    } catch (error) {
      console.error(`[gateway] dispatch to worker "${targetWorker.id}" failed:`, error);
      // Do not send a failure notice if the worker already delivered a real reply via /v1/replies.
      if (inbound.scene === "c2c" && !this.deps.replyCoordinator.hasReplied(sessionId)) {
        await this.deps.replyCoordinator.sendReply(bot, replyPayload, {
          type: "text",
          text: `服务「${targetWorker.name}」暂时不可用，请稍后重试。`,
        }).catch(() => {});
      }
    }
  }
}

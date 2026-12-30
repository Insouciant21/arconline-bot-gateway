import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { decryptSecret, encryptSecret } from "../crypto/aes.js";
import {
  normalizePrefix,
  parseScenes,
  validateManifest,
  type BotCredentials,
  type InboundMode,
  type Platform,
  type QqCredentials,
  type Scene,
  type TelegramCredentials,
  type WorkerManifest,
} from "../protocol/types.js";

export interface BotRecord {
  id: string;
  platform: Platform;
  label: string | null;
  credentials: BotCredentials;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BotPublicView {
  id: string;
  platform: Platform;
  label: string | null;
  meta: {
    appId?: string;
    botUsername?: string;
    extendedReplyGroups?: string[];
    useWebSocket?: boolean;
    webSocketIntents?: number;
  };
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRecord {
  id: string;
  name: string;
  description: string | null;
  endpointUrl: string | null;
  signingSecret: string;
  apiTokenHash: string;
  manifest: WorkerManifest | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerPublicView {
  id: string;
  name: string;
  description: string | null;
  endpointUrl: string | null;
  manifest: WorkerManifest | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GrantRecord {
  botId: string;
  workerId: string;
  enabled: boolean;
  inboundMode: InboundMode;
  commandPrefix: string | null;
  exposeAliases: boolean;
  allowedScenes: Scene[];
  allowProactive: boolean;
  allowManage: boolean;
  proactiveScenes: Scene[];
  priority: number;
  createdAt: string;
  updatedAt: string;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function generateWorkerApiToken(): string {
  return `gw_wrk_${randomBytes(32).toString("hex")}`;
}

export function generateSigningSecret(): string {
  return `gw_sec_${randomBytes(32).toString("hex")}`;
}

export function toBotPublicView(bot: BotRecord): BotPublicView {
  const meta: BotPublicView["meta"] = {};
  if (bot.platform === "qq") {
    const credentials = bot.credentials as QqCredentials;
    meta.appId = credentials.appId;
    if (credentials.extendedReplyGroups?.length) meta.extendedReplyGroups = credentials.extendedReplyGroups;
    if (credentials.useWebSocket) meta.useWebSocket = true;
    if (credentials.webSocketIntents) meta.webSocketIntents = credentials.webSocketIntents;
  } else if (bot.platform === "telegram") {
    const username = (bot.credentials as TelegramCredentials).botUsername;
    if (username) meta.botUsername = username;
  }
  return {
    id: bot.id,
    platform: bot.platform,
    label: bot.label,
    meta,
    enabled: bot.enabled,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}

export function toWorkerPublicView(worker: WorkerRecord): WorkerPublicView {
  return {
    id: worker.id,
    name: worker.name,
    description: worker.description,
    endpointUrl: worker.endpointUrl,
    manifest: worker.manifest,
    enabled: worker.enabled,
    createdAt: worker.createdAt,
    updatedAt: worker.updatedAt,
  };
}

interface RawBotRow {
  id: string;
  platform: Platform;
  label: string | null;
  credentials_enc: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface RawWorkerRow {
  id: string;
  name: string;
  description: string | null;
  endpoint_url: string | null;
  signing_secret_enc: string;
  api_token_hash: string;
  manifest_json: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface RawGrantRow {
  bot_id: string;
  worker_id: string;
  enabled: number;
  inbound_mode: InboundMode;
  command_prefix: string | null;
  expose_aliases: number;
  allowed_scenes_json: string;
  allow_proactive: number;
  allow_manage: number;
  proactive_scenes_json: string;
  priority: number;
  created_at: string;
  updated_at: string;
}

function parseJsonScenes(raw: string, fallback: Scene[]): Scene[] {
  try {
    return parseScenes(JSON.parse(raw), fallback);
  } catch {
    return fallback;
  }
}

export type RepositoryChangeReason = "bots" | "workers" | "grants";

export interface ReplyStreamState {
  seq: number;
  nextIndex: number;
  format: "plain" | "markdown";
  id?: string;
  status: "sending" | "active" | "closed";
}

export class GatewayRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly masterKey: string,
    private readonly onChange?: (reason: RepositoryChangeReason) => void,
  ) {}

  private mapBot(row: RawBotRow): BotRecord {
    const credentials = JSON.parse(decryptSecret(row.credentials_enc, this.masterKey)) as BotCredentials;
    return {
      id: row.id,
      platform: row.platform,
      label: row.label,
      credentials,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapWorker(row: RawWorkerRow): WorkerRecord {
    let manifest: WorkerManifest | null = null;
    if (row.manifest_json) {
      try {
        manifest = validateManifest(JSON.parse(row.manifest_json));
      } catch {
        manifest = null;
      }
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      endpointUrl: row.endpoint_url,
      signingSecret: decryptSecret(row.signing_secret_enc, this.masterKey),
      apiTokenHash: row.api_token_hash,
      manifest,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapGrant(row: RawGrantRow): GrantRecord {
    return {
      botId: row.bot_id,
      workerId: row.worker_id,
      enabled: row.enabled === 1,
      inboundMode: row.inbound_mode,
      commandPrefix: row.command_prefix,
      exposeAliases: row.expose_aliases === 1,
      allowedScenes: parseJsonScenes(row.allowed_scenes_json, ["c2c"]),
      allowProactive: row.allow_proactive === 1,
      allowManage: row.allow_manage === 1,
      proactiveScenes: parseJsonScenes(row.proactive_scenes_json, ["c2c"]),
      priority: row.priority,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // --- Bots ---

  upsertBot(input: {
    id: string;
    platform: Platform;
    label?: string | null;
    credentials: BotCredentials;
    enabled?: boolean;
  }): BotRecord {
    const now = new Date().toISOString();
    const encrypted = encryptSecret(JSON.stringify(input.credentials), this.masterKey);
    this.db.prepare(`
      INSERT INTO bots(id, platform, label, credentials_enc, enabled, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        platform = excluded.platform,
        label = excluded.label,
        credentials_enc = excluded.credentials_enc,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(
      input.id,
      input.platform,
      input.label ?? null,
      encrypted,
      (input.enabled ?? true) ? 1 : 0,
      now,
      now,
    );
    const saved = this.getBot(input.id)!;
    this.onChange?.("bots");
    return saved;
  }

  getBot(id: string): BotRecord | null {
    const row = this.db.prepare(
      "SELECT id, platform, label, credentials_enc, enabled, created_at, updated_at FROM bots WHERE id = ?",
    ).get(id) as RawBotRow | undefined;
    return row ? this.mapBot(row) : null;
  }

  listBots(): BotPublicView[] {
    const rows = this.db.prepare(
      "SELECT id, platform, label, credentials_enc, enabled, created_at, updated_at FROM bots ORDER BY created_at ASC, id ASC",
    ).all() as unknown as RawBotRow[];
    return rows.map((row) => toBotPublicView(this.mapBot(row)));
  }

  updateBot(
    id: string,
    patch: { label?: string | null; credentials?: BotCredentials; enabled?: boolean },
  ): BotRecord | null {
    const existing = this.getBot(id);
    if (!existing) return null;
    return this.upsertBot({
      id,
      platform: existing.platform,
      label: patch.label !== undefined ? patch.label : existing.label,
      credentials: patch.credentials ?? existing.credentials,
      enabled: patch.enabled ?? existing.enabled,
    });
  }

  deleteBot(id: string): boolean {
    const result = this.db.prepare("DELETE FROM bots WHERE id = ?").run(id);
    const removed = Number(result.changes) > 0;
    if (removed) this.onChange?.("bots");
    return removed;
  }

  // --- Workers ---

  createWorker(input: {
    id: string;
    name: string;
    description?: string | null;
    endpointUrl?: string | null;
    signingSecret?: string;
    apiToken?: string;
    manifest?: WorkerManifest | null;
    enabled?: boolean;
  }): { worker: WorkerRecord; apiToken: string; signingSecret: string } {
    const now = new Date().toISOString();
    const signingSecret = input.signingSecret?.trim() || generateSigningSecret();
    const apiToken = input.apiToken?.trim() || generateWorkerApiToken();
    const encryptedSecret = encryptSecret(signingSecret, this.masterKey);
    const tokenHash = sha256Hex(apiToken);
    const normalizedEndpoint = input.endpointUrl ? input.endpointUrl.trim() : null;

    this.db.prepare(`
      INSERT INTO workers(id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.name.trim(),
      input.description?.trim() || null,
      normalizedEndpoint,
      encryptedSecret,
      tokenHash,
      input.manifest ? JSON.stringify(input.manifest) : null,
      (input.enabled ?? true) ? 1 : 0,
      now,
      now,
    );
    const worker = this.getWorker(input.id)!;
    this.onChange?.("workers");
    return { worker, apiToken, signingSecret };
  }

  getWorker(id: string): WorkerRecord | null {
    const row = this.db.prepare(
      "SELECT id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at FROM workers WHERE id = ?",
    ).get(id) as RawWorkerRow | undefined;
    return row ? this.mapWorker(row) : null;
  }

  getWorkerByApiToken(apiToken: string): WorkerRecord | null {
    const hash = sha256Hex(apiToken);
    const row = this.db.prepare(
      "SELECT id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at FROM workers WHERE api_token_hash = ?",
    ).get(hash) as RawWorkerRow | undefined;
    return row ? this.mapWorker(row) : null;
  }

  listWorkers(): WorkerPublicView[] {
    const rows = this.db.prepare(
      "SELECT id, name, description, endpoint_url, signing_secret_enc, api_token_hash, manifest_json, enabled, created_at, updated_at FROM workers ORDER BY created_at ASC, id ASC",
    ).all() as unknown as RawWorkerRow[];
    return rows.map((row) => toWorkerPublicView(this.mapWorker(row)));
  }

  updateWorker(
    id: string,
    patch: {
      name?: string;
      description?: string | null;
      endpointUrl?: string | null;
      signingSecret?: string;
      manifest?: WorkerManifest | null;
      enabled?: boolean;
    },
  ): WorkerRecord | null {
    const existing = this.getWorker(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextSecret = patch.signingSecret?.trim() || existing.signingSecret;
    const nextEndpoint = patch.endpointUrl !== undefined
      ? (patch.endpointUrl ? patch.endpointUrl.trim() : null)
      : existing.endpointUrl;
    const nextManifest = patch.manifest !== undefined ? patch.manifest : existing.manifest;

    this.db.prepare(`
      UPDATE workers
      SET name = ?, description = ?, endpoint_url = ?, signing_secret_enc = ?, manifest_json = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.name?.trim() || existing.name,
      patch.description !== undefined ? (patch.description?.trim() || null) : existing.description,
      nextEndpoint,
      encryptSecret(nextSecret, this.masterKey),
      nextManifest ? JSON.stringify(nextManifest) : null,
      (patch.enabled ?? existing.enabled) ? 1 : 0,
      now,
      id,
    );
    const updated = this.getWorker(id);
    if (updated) this.onChange?.("workers");
    return updated;
  }

  rotateWorkerApiToken(id: string): { worker: WorkerRecord; apiToken: string } | null {
    const existing = this.getWorker(id);
    if (!existing) return null;
    const apiToken = generateWorkerApiToken();
    const now = new Date().toISOString();
    this.db.prepare(
      "UPDATE workers SET api_token_hash = ?, updated_at = ? WHERE id = ?",
    ).run(sha256Hex(apiToken), now, id);
    const worker = this.getWorker(id)!;
    this.onChange?.("workers");
    return { worker, apiToken };
  }

  deleteWorker(id: string): boolean {
    const result = this.db.prepare("DELETE FROM workers WHERE id = ?").run(id);
    const removed = Number(result.changes) > 0;
    if (removed) this.onChange?.("workers");
    return removed;
  }

  // --- Grants (Bot <-> Worker Visibility & Routing Matrix) ---

  upsertGrant(input: {
    botId: string;
    workerId: string;
    enabled?: boolean;
    inboundMode?: InboundMode;
    commandPrefix?: string | null;
    exposeAliases?: boolean;
    allowedScenes?: Scene[];
    allowProactive?: boolean;
    allowManage?: boolean;
    proactiveScenes?: Scene[];
    priority?: number;
  }): GrantRecord {
    const now = new Date().toISOString();
    const prefix = normalizePrefix(input.commandPrefix);
    const allowedScenes = input.allowedScenes?.length ? input.allowedScenes : ["c2c"];
    const proactiveScenes = input.proactiveScenes?.length ? input.proactiveScenes : ["c2c"];
    const priority = Number.isSafeInteger(input.priority) ? input.priority! : 100;

    this.db.prepare(`
      INSERT INTO grants(
        bot_id, worker_id, enabled, inbound_mode, command_prefix, expose_aliases,
        allowed_scenes_json, allow_proactive, allow_manage, proactive_scenes_json, priority, created_at, updated_at
      )
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, worker_id) DO UPDATE SET
        enabled = excluded.enabled,
        inbound_mode = excluded.inbound_mode,
        command_prefix = excluded.command_prefix,
        expose_aliases = excluded.expose_aliases,
        allowed_scenes_json = excluded.allowed_scenes_json,
        allow_proactive = excluded.allow_proactive,
        allow_manage = excluded.allow_manage,
        proactive_scenes_json = excluded.proactive_scenes_json,
        priority = excluded.priority,
        updated_at = excluded.updated_at
    `).run(
      input.botId,
      input.workerId,
      (input.enabled ?? true) ? 1 : 0,
      input.inboundMode ?? "commands",
      prefix,
      (input.exposeAliases ?? true) ? 1 : 0,
      JSON.stringify(allowedScenes),
      (input.allowProactive ?? false) ? 1 : 0,
      (input.allowManage ?? false) ? 1 : 0,
      JSON.stringify(proactiveScenes),
      priority,
      now,
      now,
    );
    const grant = this.getGrant(input.botId, input.workerId)!;
    this.onChange?.("grants");
    return grant;
  }

  getGrant(botId: string, workerId: string): GrantRecord | null {
    const row = this.db.prepare(`
      SELECT bot_id, worker_id, enabled, inbound_mode, command_prefix, expose_aliases,
             allowed_scenes_json, allow_proactive, allow_manage, proactive_scenes_json, priority, created_at, updated_at
      FROM grants WHERE bot_id = ? AND worker_id = ?
    `).get(botId, workerId) as RawGrantRow | undefined;
    return row ? this.mapGrant(row) : null;
  }

  listGrants(): GrantRecord[] {
    const rows = this.db.prepare(`
      SELECT bot_id, worker_id, enabled, inbound_mode, command_prefix, expose_aliases,
             allowed_scenes_json, allow_proactive, allow_manage, proactive_scenes_json, priority, created_at, updated_at
      FROM grants ORDER BY bot_id ASC, priority ASC, worker_id ASC
    `).all() as unknown as RawGrantRow[];
    return rows.map((row) => this.mapGrant(row));
  }

  listGrantsForBot(botId: string): GrantRecord[] {
    const rows = this.db.prepare(`
      SELECT bot_id, worker_id, enabled, inbound_mode, command_prefix, expose_aliases,
             allowed_scenes_json, allow_proactive, allow_manage, proactive_scenes_json, priority, created_at, updated_at
      FROM grants WHERE bot_id = ? ORDER BY priority ASC, worker_id ASC
    `).all(botId) as unknown as RawGrantRow[];
    return rows.map((row) => this.mapGrant(row));
  }

  listGrantsForWorker(workerId: string): GrantRecord[] {
    const rows = this.db.prepare(`
      SELECT bot_id, worker_id, enabled, inbound_mode, command_prefix, expose_aliases,
             allowed_scenes_json, allow_proactive, allow_manage, proactive_scenes_json, priority, created_at, updated_at
      FROM grants WHERE worker_id = ? ORDER BY priority ASC, bot_id ASC
    `).all(workerId) as unknown as RawGrantRow[];
    return rows.map((row) => this.mapGrant(row));
  }

  deleteGrant(botId: string, workerId: string): boolean {
    const result = this.db.prepare(
      "DELETE FROM grants WHERE bot_id = ? AND worker_id = ?",
    ).run(botId, workerId);
    const removed = Number(result.changes) > 0;
    if (removed) this.onChange?.("grants");
    return removed;
  }

  // --- Idempotency & Sessions ---

  createCallbackRoute(input: { botId: string; workerId: string; scene: Scene; conversationId: string; data: string; threadId?: number; messageId?: string }): string {
    const now = Date.now();
    this.db.prepare("DELETE FROM callback_routes WHERE expires_at <= ?").run(now);
    const token = `gwcb_${randomBytes(18).toString("base64url")}`;
    this.db.prepare("INSERT INTO callback_routes(token, bot_id, worker_id, scene, conversation_id, thread_id, message_id, data, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(token, input.botId, input.workerId, input.scene, input.conversationId, input.threadId ?? null,
        input.messageId ?? null, input.data, now + 7 * 86_400_000);
    return token;
  }

  getCallbackRoute(input: { botId: string; scene: Scene; conversationId: string; token: string; threadId?: number; messageId: string }) {
    return this.db.prepare(`SELECT worker_id AS workerId, data FROM callback_routes
      WHERE token = ? AND bot_id = ? AND scene = ? AND conversation_id = ? AND expires_at > ?
        AND (message_id = ? OR (message_id IS NULL AND thread_id IS ?))`)
      .get(input.token, input.botId, input.scene, input.conversationId, Date.now(), input.messageId,
        input.threadId === 1 ? null : input.threadId ?? null) as { workerId: string; data: string } | undefined;
  }

  recordWebhookEvent(botId: string, eventId: string, now = Date.now()): boolean {
    const cutoff = now - 24 * 60 * 60 * 1000;
    this.db.prepare("DELETE FROM webhook_events WHERE received_at < ?").run(cutoff);
    const result = this.db.prepare(
      "INSERT OR IGNORE INTO webhook_events(bot_id, event_id, received_at) VALUES(?, ?, ?)",
    ).run(botId, eventId, now);
    return Number(result.changes) > 0;
  }

  getOutboundIdempotency<T>(workerId: string, key: string, now = Date.now()): T | null {
    const cutoff = now - 24 * 60 * 60 * 1000;
    this.db.prepare("DELETE FROM outbound_idempotency WHERE created_at < ?").run(cutoff);
    const row = this.db.prepare(
      "SELECT response_json FROM outbound_idempotency WHERE worker_id = ? AND idempotency_key = ?",
    ).get(workerId, key) as { response_json: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.response_json) as T;
    } catch {
      return null;
    }
  }

  saveOutboundIdempotency(workerId: string, key: string, response: unknown, now = Date.now()): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO outbound_idempotency(worker_id, idempotency_key, response_json, created_at)
      VALUES(?, ?, ?, ?)
    `).run(workerId, key, JSON.stringify(response), now);
  }

  createAdminSession(tokenHash: string, expiresAt: number, now = Date.now()): void {
    this.db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").run(now);
    this.db.prepare(
      "INSERT INTO admin_sessions(token_hash, created_at, expires_at) VALUES(?, ?, ?)",
    ).run(tokenHash, now, expiresAt);
  }

  hasValidAdminSession(tokenHash: string, now = Date.now()): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS ok FROM admin_sessions WHERE token_hash = ? AND expires_at > ?",
    ).get(tokenHash, now) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  deleteAdminSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(tokenHash);
  }

  // --- Reply session seq tracking (survives process restart so msg_seq never collides) ---

  getReplySessionState(sessionId: string, now = Date.now()) {
    this.db.prepare("DELETE FROM reply_sessions WHERE expires_at <= ?").run(now);
    const row = this.db.prepare(
      "SELECT sent_count, max_messages, has_delivered, expires_at, stream_json FROM reply_sessions WHERE session_id = ?",
    ).get(sessionId) as { sent_count: number; max_messages: number; has_delivered: number; expires_at: number; stream_json: string | null } | undefined;
    return row
      ? { sentCount: row.sent_count, maxMessages: row.max_messages, hasDelivered: row.has_delivered === 1,
          expiresAt: row.expires_at, stream: row.stream_json ? JSON.parse(row.stream_json) as ReplyStreamState | null : null }
      : null;
  }

  recordReplySessionSent(sessionId: string, seq: number, maxMessages: number, expiresAt: number, hasDelivered = false, stream?: ReplyStreamState | null): void {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO reply_sessions(session_id, sent_count, max_messages, has_delivered, expires_at, updated_at, stream_json)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        sent_count = MAX(reply_sessions.sent_count, excluded.sent_count),
        max_messages = MAX(reply_sessions.max_messages, excluded.max_messages),
        has_delivered = MAX(reply_sessions.has_delivered, excluded.has_delivered),
        expires_at = MAX(reply_sessions.expires_at, excluded.expires_at),
        stream_json = COALESCE(excluded.stream_json, reply_sessions.stream_json),
        updated_at = excluded.updated_at
    `).run(sessionId, seq, maxMessages, hasDelivered ? 1 : 0, expiresAt, now, stream === undefined ? null : JSON.stringify(stream));
  }
}

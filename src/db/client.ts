import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      label TEXT,
      credentials_enc TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      endpoint_url TEXT,
      signing_secret_enc TEXT NOT NULL,
      api_token_hash TEXT NOT NULL UNIQUE,
      manifest_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS grants (
      bot_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      inbound_mode TEXT NOT NULL DEFAULT 'commands',
      command_prefix TEXT,
      expose_aliases INTEGER NOT NULL DEFAULT 1,
      allowed_scenes_json TEXT NOT NULL DEFAULT '["c2c"]',
      allow_proactive INTEGER NOT NULL DEFAULT 0,
      allow_manage INTEGER NOT NULL DEFAULT 0,
      proactive_scenes_json TEXT NOT NULL DEFAULT '["c2c"]',
      priority INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (bot_id, worker_id),
      FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE,
      FOREIGN KEY (worker_id) REFERENCES workers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS grants_bot_idx ON grants(bot_id, priority, worker_id);
    CREATE INDEX IF NOT EXISTS grants_worker_idx ON grants(worker_id);

    CREATE TABLE IF NOT EXISTS callback_routes (
      token TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      scene TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      thread_id INTEGER,
      message_id TEXT,
      data TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS callback_routes_expires_idx ON callback_routes(expires_at);

    CREATE TABLE IF NOT EXISTS webhook_events (
      bot_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, event_id)
    );

    CREATE INDEX IF NOT EXISTS webhook_events_time_idx ON webhook_events(received_at);

    CREATE TABLE IF NOT EXISTS outbound_idempotency (
      worker_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (worker_id, idempotency_key),
      FOREIGN KEY (worker_id) REFERENCES workers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS outbound_idempotency_time_idx ON outbound_idempotency(created_at);

    CREATE TABLE IF NOT EXISTS reply_sessions (
      session_id TEXT PRIMARY KEY,
      sent_count INTEGER NOT NULL DEFAULT 0,
      max_messages INTEGER NOT NULL,
      has_delivered INTEGER NOT NULL DEFAULT 0,
      stream_json TEXT,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS reply_sessions_expires_idx ON reply_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS admin_sessions_expires_idx ON admin_sessions(expires_at);
  `);
  const grantCols = db.prepare("PRAGMA table_info(grants)").all() as Array<{ name: string }>;
  if (!grantCols.some((col) => col.name === "allow_manage")) {
    db.exec("ALTER TABLE grants ADD COLUMN allow_manage INTEGER NOT NULL DEFAULT 0");
  }
  const callbackCols = db.prepare("PRAGMA table_info(callback_routes)").all() as Array<{ name: string }>;
  if (!callbackCols.some((col) => col.name === "thread_id")) db.exec("ALTER TABLE callback_routes ADD COLUMN thread_id INTEGER");
  if (!callbackCols.some((col) => col.name === "message_id")) db.exec("ALTER TABLE callback_routes ADD COLUMN message_id TEXT");
  const replySessionCols = db.prepare("PRAGMA table_info(reply_sessions)").all() as Array<{ name: string }>;
  if (!replySessionCols.some((col) => col.name === "has_delivered")) {
    db.exec("ALTER TABLE reply_sessions ADD COLUMN has_delivered INTEGER NOT NULL DEFAULT 0");
  }
  if (!replySessionCols.some((col) => col.name === "stream_json")) {
    db.exec("ALTER TABLE reply_sessions ADD COLUMN stream_json TEXT");
  }
  return db;
}

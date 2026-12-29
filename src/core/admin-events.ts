import type { BotPublicView, GrantRecord, WorkerPublicView } from "../db/repositories.js";

export type AdminChangeReason = "initial" | "bots" | "workers" | "grants";
export type AdminMutationReason = Exclude<AdminChangeReason, "initial">;

export interface AdminSnapshotEvent {
  type: "snapshot";
  version: number;
  reason: AdminChangeReason;
  bots: BotPublicView[];
  workers: WorkerPublicView[];
  grants: GrantRecord[];
}

interface AdminStreamClient {
  id: number;
  sessionKey?: string;
  send: (event: AdminSnapshotEvent) => void;
  close: () => void;
}

export interface AdminEventHubOptions {
  maxClients?: number;
}

const MAX_REVOKED_SESSIONS = 1_000;

export class AdminEventHub {
  private readonly clients = new Set<AdminStreamClient>();
  private readonly revokedSessions = new Map<string, number>();
  private readonly maxClients: number;
  private version = 0;
  private nextClientId = 1;
  private disposed = false;

  constructor(
    private readonly readSnapshot: () => {
      bots: BotPublicView[];
      workers: WorkerPublicView[];
      grants: GrantRecord[];
    },
    options: AdminEventHubOptions = {},
  ) {
    this.maxClients = options.maxClients ?? 32;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get currentVersion(): number {
    return this.version;
  }

  snapshot(reason: AdminChangeReason = "initial"): AdminSnapshotEvent {
    const data = this.readSnapshot();
    return {
      type: "snapshot",
      version: this.version,
      reason,
      ...data,
    };
  }

  subscribe(opts: {
    sessionKey?: string;
    send: (event: AdminSnapshotEvent) => void;
    close: () => void;
  }): (() => void) | null {
    if (this.disposed || this.clients.size >= this.maxClients) {
      return null;
    }
    const client: AdminStreamClient = {
      id: this.nextClientId++,
      ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
      send: opts.send,
      close: opts.close,
    };
    this.clients.add(client);
    return () => {
      this.clients.delete(client);
    };
  }

  notify(reason: AdminMutationReason): void {
    if (this.disposed) return;
    this.version += 1;
    if (this.clients.size === 0) return;
    const event = this.snapshot(reason);
    for (const client of Array.from(this.clients)) {
      try {
        client.send(event);
      } catch {
        this.clients.delete(client);
        try {
          client.close();
        } catch {
          // Ignore close failures for disconnected clients.
        }
      }
    }
  }

  closeSession(sessionKey: string): void {
    for (const client of Array.from(this.clients)) {
      if (client.sessionKey === sessionKey) {
        this.clients.delete(client);
        try {
          client.close();
        } catch {
          // Ignore close failures.
        }
      }
    }
  }

  revokeSession(sessionKey: string, expiresAtMs: number, now = Date.now()): void {
    this.closeSession(sessionKey);
    for (const [key, exp] of this.revokedSessions) {
      if (exp <= now) this.revokedSessions.delete(key);
    }
    if (expiresAtMs > now) {
      while (this.revokedSessions.size >= MAX_REVOKED_SESSIONS) {
        const oldest = this.revokedSessions.keys().next().value;
        if (!oldest) break;
        this.revokedSessions.delete(oldest);
      }
      this.revokedSessions.set(sessionKey, expiresAtMs);
    }
  }

  isSessionRevoked(sessionKey: string, now = Date.now()): boolean {
    const exp = this.revokedSessions.get(sessionKey);
    if (exp === undefined) return false;
    if (exp <= now) {
      this.revokedSessions.delete(sessionKey);
      return false;
    }
    return true;
  }

  dispose(): void {
    this.disposed = true;
    for (const client of Array.from(this.clients)) {
      this.clients.delete(client);
      try {
        client.close();
      } catch {
        // Ignore close failures.
      }
    }
    this.revokedSessions.clear();
  }
}

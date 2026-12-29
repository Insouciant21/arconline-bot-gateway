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
  sessionTokenHash?: string;
  send: (event: AdminSnapshotEvent) => void;
  close: () => void;
}

export interface AdminEventHubOptions {
  maxClients?: number;
}

export class AdminEventHub {
  private readonly clients = new Set<AdminStreamClient>();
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
    sessionTokenHash?: string;
    send: (event: AdminSnapshotEvent) => void;
    close: () => void;
  }): (() => void) | null {
    if (this.disposed || this.clients.size >= this.maxClients) {
      return null;
    }
    const client: AdminStreamClient = {
      id: this.nextClientId++,
      ...(opts.sessionTokenHash ? { sessionTokenHash: opts.sessionTokenHash } : {}),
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

  closeSession(sessionTokenHash: string): void {
    for (const client of Array.from(this.clients)) {
      if (client.sessionTokenHash === sessionTokenHash) {
        this.clients.delete(client);
        try {
          client.close();
        } catch {
          // Ignore close failures.
        }
      }
    }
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
  }
}

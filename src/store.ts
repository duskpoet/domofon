import type { Status } from "./domofon.js";

/**
 * A request as kept in a store. Plain JSON: times are epoch ms, and `meta` must survive
 * `JSON.stringify` if the store serialises it.
 */
export interface StoredRecord {
  id: string;
  status: Status;
  /** Telegram message holding the clip; a press must match it. */
  messageId: number;
  /** Plain-text caption as sent (before escaping), reused when the status line is added. */
  caption: string;
  createdAt: number;
  expiresAt?: number;
  decidedAt?: number;
  decidedBy?: { userId: number; username?: string };
  meta?: Record<string, unknown>;
}

/** The transition out of "pending". */
export interface Outcome {
  status: Exclude<Status, "pending">;
  decidedBy?: { userId: number; username?: string };
  decidedAt?: number;
}

/**
 * Where domofon keeps requests. Every method may be called from several invocations at once,
 * so `create` and `decide` must be atomic.
 */
export interface DomofonStore {
  get(id: string): Promise<StoredRecord | undefined>;
  /** Stores a new record. Returns false (and changes nothing) if the id is already taken. */
  create(rec: StoredRecord): Promise<boolean>;
  /**
   * Compare-and-set: applies `outcome` only if the record exists, is still "pending" and has
   * this `messageId`. Returns the updated record, or undefined if nothing changed.
   */
  decide(id: string, messageId: number, outcome: Outcome): Promise<StoredRecord | undefined>;
  /** Every pending record; used to arm expiry timers and by `sweep()`. */
  listPending(): Promise<StoredRecord[]>;
}

export interface MemoryStoreOptions {
  /** Keep finished records this long. Default 1h. */
  retainMs?: number;
  /** Cap on finished records; the oldest are dropped first. Default 1000. */
  maxRecords?: number;
}

/**
 * The default store: a Map in this process. Eviction is lazy: each call drops finished records
 * older than `retainMs`, then the oldest beyond `maxRecords`. Pending records are never dropped.
 */
export class MemoryStore implements DomofonStore {
  readonly #retainMs: number;
  readonly #maxRecords: number;
  readonly #records = new Map<string, StoredRecord>();
  /** Finished ids in finish order -> finish time (ms). */
  readonly #finished = new Map<string, number>();

  constructor({ retainMs = 60 * 60 * 1000, maxRecords = 1000 }: MemoryStoreOptions = {}) {
    this.#retainMs = retainMs;
    this.#maxRecords = maxRecords;
  }

  async get(id: string): Promise<StoredRecord | undefined> {
    this.#prune();
    const rec = this.#records.get(id);
    return rec && copy(rec);
  }

  async create(rec: StoredRecord): Promise<boolean> {
    this.#prune();
    if (this.#records.has(rec.id)) return false;
    this.#records.set(rec.id, copy(rec));
    if (rec.status !== "pending") this.#finished.set(rec.id, Date.now());
    return true;
  }

  async decide(id: string, messageId: number, outcome: Outcome): Promise<StoredRecord | undefined> {
    this.#prune();
    const rec = this.#records.get(id);
    if (!rec || rec.status !== "pending" || rec.messageId !== messageId) return undefined;
    rec.status = outcome.status;
    if (outcome.decidedBy) rec.decidedBy = { ...outcome.decidedBy };
    if (outcome.decidedAt !== undefined) rec.decidedAt = outcome.decidedAt;
    this.#finished.set(id, Date.now());
    const out = copy(rec);
    this.#prune();
    return out;
  }

  async listPending(): Promise<StoredRecord[]> {
    this.#prune();
    return [...this.#records.values()].filter((r) => r.status === "pending").map(copy);
  }

  #prune(): void {
    const now = Date.now();
    for (const [id, finishedAt] of this.#finished) {
      if (now - finishedAt < this.#retainMs && this.#finished.size <= this.#maxRecords) break;
      this.#finished.delete(id);
      this.#records.delete(id);
    }
  }
}

function copy(rec: StoredRecord): StoredRecord {
  const out = { ...rec };
  if (rec.decidedBy) out.decidedBy = { ...rec.decidedBy };
  return out;
}

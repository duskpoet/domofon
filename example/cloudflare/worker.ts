/**
 * domofon on Cloudflare Workers: one Durable Object ("door") holds the requests in its storage,
 * and Telegram delivers button presses to a webhook.
 *
 *   POST /knock     the page uploads a clip; the reply waits for the decision (same page as ../index.html)
 *   POST /telegram  Telegram's webhook calls
 *   POST /setup     registers the webhook; needs "Authorization: Bearer <TG_WEBHOOK_SECRET>"
 *
 * Every route runs inside the same Durable Object, so request(), handleWebhook() and wait() share
 * one Domofon instance and wait() resolves as soon as the owner presses a button. The DO alarm runs
 * sweep(), so requests nobody waits for still expire, and drops old finished records.
 *
 * Deploy: see "Serverless (webhook mode)" in the README.
 */
import { createDomofon, DomofonError, type Domofon, type DomofonStore, type Outcome, type StoredRecord } from "../../src/index.js";
import pageModule from "../index.html";

// wrangler's "Text" rule makes this a string (Bun's types describe it differently).
const page = pageModule as unknown as string;

const TTL_MS = 5 * 60_000;
const RETAIN_MS = 24 * 60 * 60_000;
const PREFIX = "rec:";

interface Env {
  DOOR: DurableObjectNamespace;
  TG_TOKEN: string;
  TG_CHAT_ID: string;
  TG_WEBHOOK_SECRET: string;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === "/" && req.method === "GET") {
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (pathname === "/knock" || pathname === "/telegram" || pathname === "/setup") {
      return env.DOOR.get(env.DOOR.idFromName("door")).fetch(req);
    }
    return new Response("not found", { status: 404 });
  },
};

/** DomofonStore on Durable Object storage. Transactions make create/decide atomic. */
class StorageStore implements DomofonStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  get(id: string) {
    return this.storage.get<StoredRecord>(PREFIX + id);
  }

  create(rec: StoredRecord) {
    return this.storage.transaction(async (txn) => {
      if ((await txn.get(PREFIX + rec.id)) !== undefined) return false;
      await txn.put(PREFIX + rec.id, rec);
      return true;
    });
  }

  decide(id: string, messageId: number, outcome: Outcome) {
    return this.storage.transaction(async (txn) => {
      const rec = await txn.get<StoredRecord>(PREFIX + id);
      if (!rec || rec.status !== "pending" || rec.messageId !== messageId) return undefined;
      const next: StoredRecord = { ...rec, ...outcome };
      await txn.put(PREFIX + id, next);
      return next;
    });
  }

  async listPending() {
    const all = await this.storage.list<StoredRecord>({ prefix: PREFIX });
    return [...all.values()].filter((r) => r.status === "pending");
  }

  /** Deletes finished records older than `retainMs`; returns the earliest pending expiry. */
  async prune(retainMs: number): Promise<number | undefined> {
    const now = Date.now();
    let next: number | undefined;
    for (const [key, rec] of await this.storage.list<StoredRecord>({ prefix: PREFIX })) {
      if (rec.status === "pending") {
        if (rec.expiresAt !== undefined) next = Math.min(next ?? Infinity, rec.expiresAt);
      } else if (now - (rec.decidedAt ?? rec.expiresAt ?? rec.createdAt) > retainMs) {
        await this.storage.delete(key);
      }
    }
    return next;
  }
}

export class Door {
  readonly #storage: DurableObjectStorage;
  readonly #store: StorageStore;
  readonly #door: Domofon;
  readonly #secret: string;

  constructor(state: DurableObjectState, env: Env) {
    this.#storage = state.storage;
    this.#store = new StorageStore(state.storage);
    this.#secret = env.TG_WEBHOOK_SECRET;
    this.#door = createDomofon({
      token: env.TG_TOKEN,
      chatId: Number(env.TG_CHAT_ID),
      mode: "webhook",
      webhookSecret: env.TG_WEBHOOK_SECRET,
      store: this.#store,
      ttlMs: TTL_MS,
      onDecision: (d) => console.log(`knock ${d.id}: ${d.status}`),
    });
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const hook = new URL("/telegram", url).href;
    switch (url.pathname) {
      case "/telegram":
        return this.#door.handleWebhook(req);
      case "/setup":
        if (req.method !== "POST" || req.headers.get("authorization") !== `Bearer ${this.#secret}`) {
          return new Response("forbidden", { status: 403 });
        }
        await this.#door.setWebhook(hook);
        return new Response(`webhook set to ${hook}\n`);
      case "/knock":
        if (req.method !== "POST") return new Response(null, { status: 405 });
        return this.#knock(req);
    }
    return new Response("not found", { status: 404 });
  }

  async #knock(req: Request): Promise<Response> {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return Response.json({ error: "expected multipart/form-data" }, { status: 400 });
    }
    const video = form.get("video");
    if (!(video instanceof Blob) || video.size === 0) {
      return Response.json({ error: "missing video" }, { status: 400 });
    }
    const meta = {
      name: String(form.get("name") ?? "").slice(0, 100) || "(no name)",
      ip: req.headers.get("cf-connecting-ip") ?? "?",
      ua: (req.headers.get("user-agent") ?? "?").slice(0, 200),
    };

    let id: string;
    try {
      const d = await this.#door.request(video, undefined, meta);
      id = d.id;
      // The alarm expires the request even if the visitor leaves and nobody presses a button.
      const expiresAt = d.expiresAt!.getTime();
      const alarm = await this.#storage.getAlarm();
      if (alarm === null || alarm > expiresAt) await this.#storage.setAlarm(expiresAt);
    } catch (e) {
      if (e instanceof DomofonError && e.code === "too_large") {
        return Response.json({ error: "clip too large" }, { status: 413 });
      }
      console.error("request failed", e);
      return Response.json({ error: "could not reach Telegram" }, { status: 502 });
    }

    try {
      // req.signal aborts when the visitor closes the tab (compatibility flag enable_request_signal).
      const d = await this.#door.wait(id, { signal: req.signal });
      return Response.json({ id, status: d.status, by: d.decidedBy?.username ?? null });
    } catch (e) {
      if (req.signal.aborted) return new Response(null, { status: 499 });
      console.error(`knock ${id}: wait failed`, e);
      return Response.json({ error: "wait failed" }, { status: 503 });
    }
  }

  async alarm(): Promise<void> {
    await this.#door.sweep();
    const next = await this.#store.prune(RETAIN_MS);
    if (next !== undefined) await this.#storage.setAlarm(next);
  }
}

// Just enough of the Workers types for this file, so it typechecks without @cloudflare/workers-types.
interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
  transaction<T>(fn: (txn: DurableObjectStorage) => Promise<T>): Promise<T>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}

interface DurableObjectState {
  storage: DurableObjectStorage;
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(req: Request): Promise<Response> };
}

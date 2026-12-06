import { CAPTION_BODY_LIMIT, defaultCaption, escapeHtml, truncate, type CaptionInput } from "./caption.js";
import { DomofonError, type DomofonErrorCode } from "./errors.js";
import { MemoryStore, type DomofonStore, type StoredRecord } from "./store.js";
import { TelegramApi, TelegramError, type TgCallbackQuery, type TgUpdate } from "./telegram.js";

export type Status = "pending" | "approved" | "declined" | "expired";

export interface Decision {
  id: string;
  status: Status;
  decidedBy?: { userId: number; username?: string };
  decidedAt?: Date;
  createdAt: Date;
  expiresAt?: Date;
  meta?: Record<string, unknown>;
}

export type VideoInput = Blob | Uint8Array;
export type Logger = Pick<Console, "debug" | "info" | "warn" | "error">;

export interface DomofonOptions {
  /** Bot token. */
  token: string;
  /** Chat the clips are sent to (a private chat with the bot). */
  chatId: number;
  /**
   * How button presses arrive. "polling" (default): `start()` runs a getUpdates loop.
   * "webhook": Telegram POSTs updates to your endpoint, which passes them to `handleWebhook()`.
   */
  mode?: "polling" | "webhook";
  /** Required in webhook mode: the secret Telegram sends in X-Telegram-Bot-Api-Secret-Token. */
  webhookSecret?: string;
  /** Where requests are kept. Default: a MemoryStore built from `retainMs` and `maxRecords`. */
  store?: DomofonStore;
  /** Pending requests expire after this many ms. Default: never. */
  ttlMs?: number;
  /** Called for every decision this instance records (approved, declined or expired). */
  onDecision?: (decision: Decision) => void;
  /** Called on fatal poll errors (401 unauthorized, 409 conflict); the loop has already stopped. */
  onError?: (err: DomofonError) => void;
  /** Default: console. */
  logger?: Logger;
  /** Default store only: keep finished records this long. Default 1h. */
  retainMs?: number;
  /** Default store only: cap on finished records; the oldest are dropped first. Default 1000. */
  maxRecords?: number;
  /** Builds the caption as plain text; it is HTML-escaped and truncated by the library. */
  caption?: (req: CaptionInput) => string;
  /** @internal Bot API base URL, for tests against a mock. */
  apiBase?: string;
}

export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SetWebhookOptions {
  /** Drop updates Telegram queued before this call. Default false. */
  dropPendingUpdates?: boolean;
}

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const CALLBACK_RE = /^([ad]):([A-Za-z0-9_-]{1,48})$/;
const SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/;
const SECRET_HEADER = "x-telegram-bot-api-secret-token";
const POLL_TIMEOUT_S = 30;
const POLL_FETCH_TIMEOUT_MS = (POLL_TIMEOUT_S + 15) * 1000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;
const DONE: Promise<void> = Promise.resolve();

type Timer = ReturnType<typeof setTimeout>;

interface Waiter {
  resolve: (d: Decision) => void;
  reject: (e: unknown) => void;
}

/** Result of a lazy expiry check: the current record, and the caption edit if this call expired it. */
interface Expiry {
  rec: StoredRecord;
  expired: boolean;
  done: Promise<void>;
}

export function createDomofon(options: DomofonOptions): Domofon {
  return new Domofon(options);
}

export class Domofon {
  readonly #api: TelegramApi;
  readonly #chatId: number;
  readonly #webhook: boolean;
  readonly #secret: string | undefined;
  readonly #store: DomofonStore;
  readonly #ttlMs: number | undefined;
  readonly #onDecision: ((d: Decision) => void) | undefined;
  readonly #onError: ((err: DomofonError) => void) | undefined;
  readonly #log: Logger;
  readonly #caption: (req: CaptionInput) => string;

  /** Ids whose upload is in flight, so a concurrent request can't take them. */
  readonly #reserved = new Set<string>();
  readonly #waiters = new Map<string, Set<Waiter>>();
  /** Polling mode: expiry timers of pending records. */
  readonly #timers = new Map<string, Timer>();

  #running = false;
  #starting: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #abort: AbortController | undefined;
  #loop: Promise<void> | undefined;
  #offset = 0;

  constructor(options: DomofonOptions) {
    this.#api = new TelegramApi(options.token, options.apiBase ?? "https://api.telegram.org");
    this.#chatId = options.chatId;
    this.#webhook = options.mode === "webhook";
    this.#secret = options.webhookSecret;
    if (this.#webhook && (typeof this.#secret !== "string" || !SECRET_RE.test(this.#secret))) {
      throw new TypeError("webhook mode needs webhookSecret matching ^[A-Za-z0-9_-]{1,256}$");
    }
    this.#store =
      options.store ?? new MemoryStore({ retainMs: options.retainMs, maxRecords: options.maxRecords });
    this.#ttlMs = options.ttlMs;
    this.#onDecision = options.onDecision;
    this.#onError = options.onError;
    this.#log = options.logger ?? console;
    this.#caption = options.caption ?? defaultCaption;
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Polling mode: validates the token (getMe), removes any webhook, then starts the poll loop.
   * Webhook mode: only validates the token; calling it is optional.
   */
  async start(): Promise<void> {
    if (this.#stopping) await this.#stopping;
    if (this.#running) return;
    this.#starting ??= this.#doStart().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #doStart(): Promise<void> {
    try {
      await this.#api.call("getMe");
      if (!this.#webhook) await this.#api.call("deleteWebhook", { drop_pending_updates: false });
    } catch (e) {
      throw toDomofonError(e, "start failed");
    }
    this.#running = true;
    if (this.#webhook) {
      this.#log.info("domofon: started (webhook mode)");
      return;
    }
    const abort = (this.#abort = new AbortController());
    this.#loop = this.#pollLoop(abort.signal);
    try {
      for (const rec of await this.#store.listPending()) this.#armExpiry(rec);
    } catch (e) {
      this.#log.error("domofon: failed to arm expiry timers", e);
    }
    this.#log.info("domofon: started");
  }

  /**
   * Polling mode: stops the loop, rejects pending wait() calls with "stopped" and acks the last
   * update offset. Webhook mode: rejects pending wait() calls with "stopped".
   */
  async stop(): Promise<void> {
    if (this.#starting) await this.#starting.catch(() => {});
    if (this.#webhook) {
      this.#running = false;
      this.#rejectWaiters();
      return;
    }
    if (this.#stopping) return this.#stopping;
    if (!this.#running) return;
    this.#stopping = this.#doStop().finally(() => {
      this.#stopping = undefined;
    });
    return this.#stopping;
  }

  async #doStop(): Promise<void> {
    this.#teardown();
    await this.#loop;
    if (this.#offset > 0) {
      try {
        // Confirms every update below the offset, so a restart doesn't see them again.
        await this.#api.call("getUpdates", { offset: this.#offset, timeout: 0, limit: 1 });
      } catch (e) {
        this.#log.warn("domofon: failed to ack the last update offset", e);
      }
    }
    this.#log.info("domofon: stopped");
  }

  /** Synchronous part of stopping, shared with fatal poll errors. */
  #teardown(): void {
    this.#running = false;
    this.#abort?.abort();
    for (const t of this.#timers.values()) clearTimeout(t);
    this.#timers.clear();
    this.#rejectWaiters();
  }

  #rejectWaiters(): void {
    for (const [id, set] of this.#waiters) {
      for (const w of [...set]) w.reject(new DomofonError("stopped", `stopped while waiting for ${id}`));
    }
    this.#waiters.clear();
  }

  // ---------------------------------------------------------------- public API

  /** Uploads the clip with Approve / Decline buttons. Resolves once Telegram has accepted it. */
  async request(video: VideoInput, id?: string, meta?: Record<string, unknown>): Promise<Decision> {
    if (!this.#webhook && !this.#running) throw new DomofonError("not_started", "call start() before request()");
    if (id === undefined) {
      id = await randomId();
    } else if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new DomofonError("invalid_id", "id must match ^[A-Za-z0-9_-]{1,48}$");
    }
    if (this.#reserved.has(id)) throw duplicate(id);
    const size = video instanceof Blob ? video.size : video.byteLength;
    if (size > MAX_VIDEO_BYTES) {
      throw new DomofonError("too_large", `video is ${size} bytes; the limit is ${MAX_VIDEO_BYTES}`);
    }

    this.#reserved.add(id);
    try {
      if (await this.#store.get(id)) throw duplicate(id);
      const createdAt = new Date();
      const caption = truncate(this.#caption(meta ? { id, meta, createdAt } : { id, createdAt }), CAPTION_BODY_LIMIT);
      const file = await toVideoBlob(video);

      const form = new FormData();
      form.set("chat_id", String(this.#chatId));
      form.set("video", file.blob, `${id}.${file.ext}`);
      form.set("caption", escapeHtml(caption));
      form.set("parse_mode", "HTML");
      form.set("supports_streaming", "true");
      form.set("reply_markup", JSON.stringify(keyboard(id)));

      let message: { message_id: number };
      try {
        message = await this.#api.call("sendVideo", form);
      } catch (e) {
        throw toDomofonError(e, "sendVideo failed", "telegram");
      }

      const rec: StoredRecord = { id, status: "pending", messageId: message.message_id, caption, createdAt: createdAt.getTime() };
      if (this.#ttlMs !== undefined) rec.expiresAt = rec.createdAt + this.#ttlMs;
      if (meta) rec.meta = meta;
      let created: boolean;
      try {
        created = await this.#store.create(rec);
      } catch (e) {
        await this.#deleteMessage(message.message_id);
        throw e;
      }
      if (!created) {
        // Another instance took the id during the upload; its message must not get our buttons.
        await this.#deleteMessage(message.message_id);
        throw duplicate(id);
      }
      if (this.#running && !this.#webhook) this.#armExpiry(rec);
      return snapshot(rec);
    } finally {
      this.#reserved.delete(id);
    }
  }

  /** Current decision; does not block. */
  async check(id: string): Promise<Decision> {
    return snapshot(await this.#get(id));
  }

  /** Resolves on approved / declined / expired. */
  async wait(id: string, { timeoutMs, signal }: WaitOptions = {}): Promise<Decision> {
    const rec = await this.#get(id);
    if (rec.status !== "pending") return snapshot(rec);
    if (signal?.aborted) throw signal.reason;
    if (!this.#webhook && !this.#running) throw new DomofonError("stopped", "domofon is not running");

    let waiter!: Waiter;
    const result = new Promise<Decision>((resolve, reject) => {
      let set = this.#waiters.get(id);
      if (!set) this.#waiters.set(id, (set = new Set()));
      let timer: Timer | undefined;
      let expiryTimer: Timer | undefined;
      const onAbort = () => waiter.reject(signal!.reason);
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(expiryTimer);
        signal?.removeEventListener("abort", onAbort);
        set.delete(waiter);
        if (set.size === 0 && this.#waiters.get(id) === set) this.#waiters.delete(id);
      };
      waiter = {
        resolve: (d) => (cleanup(), resolve(d)),
        reject: (e) => (cleanup(), reject(e)),
      };
      set.add(waiter);
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => waiter.reject(new DomofonError("timeout", `no decision for ${id} within ${timeoutMs}ms`)),
          clampDelay(timeoutMs),
        );
      }
      // Webhook mode has no per-record timers, so the waiter checks expiry itself.
      if (this.#webhook && rec.expiresAt !== undefined) {
        const expiresAt = rec.expiresAt;
        const arm = () => {
          expiryTimer = setTimeout(() => {
            if (Date.now() < expiresAt) return arm(); // the delay was clamped
            this.#get(id).then(
              (r) => r.status !== "pending" && waiter.resolve(snapshot(r)),
              (e) => waiter.reject(e),
            );
          }, clampDelay(expiresAt - Date.now()));
        };
        arm();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    // The record may have been decided between the read above and registering the waiter.
    this.#store.get(id).then(
      (r) => r && r.status !== "pending" && waiter.resolve(snapshot(r)),
      (e) => this.#log.warn("domofon: store read failed", e),
    );
    return result;
  }

  /**
   * Expires every pending request whose time has passed and edits its caption to "⌛ Expired".
   * For webhook mode, where there are no timers: run it from a cron trigger or an alarm.
   * Resolves with the requests this call expired, once their captions are edited.
   */
  async sweep(): Promise<Decision[]> {
    const now = Date.now();
    const expired: Decision[] = [];
    const edits: Promise<void>[] = [];
    for (const rec of await this.#store.listPending()) {
      if (rec.expiresAt === undefined || now < rec.expiresAt) continue;
      const r = await this.#expireIfDue(rec);
      if (r.expired) expired.push(snapshot(r.rec));
      edits.push(r.done);
    }
    await Promise.all(edits);
    return expired;
  }

  // ---------------------------------------------------------------- webhook

  /**
   * Processes one Telegram update (the parsed body of a webhook call). Resolves once the
   * decision is stored and the callback is answered. Throws only if the store fails.
   */
  async handleUpdate(update: unknown): Promise<void> {
    const q = callbackQueryOf(update);
    if (!q) return;
    await Promise.all(await this.#onCallback(q));
  }

  /** True if the request carries this instance's webhook secret. */
  verifyWebhook(request: Request): boolean {
    if (!this.#secret) return false;
    return safeEqual(request.headers.get(SECRET_HEADER) ?? "", this.#secret);
  }

  /** Verifies, parses and handles a webhook call. Use the Response as the reply to Telegram. */
  async handleWebhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    if (!this.verifyWebhook(request)) return new Response(null, { status: 401 });
    let update: unknown;
    try {
      update = await request.json();
    } catch {
      return new Response(null, { status: 400 });
    }
    try {
      await this.handleUpdate(update);
    } catch (e) {
      // A non-2xx reply makes Telegram deliver the update again later.
      this.#log.error("domofon: failed to handle webhook update", e);
      return new Response(null, { status: 500 });
    }
    return new Response(null, { status: 200 });
  }

  /** Points the bot's webhook at `url`, sending only callback queries and the webhook secret. */
  async setWebhook(url: string, { dropPendingUpdates = false }: SetWebhookOptions = {}): Promise<void> {
    if (!this.#webhook) throw new TypeError('setWebhook() needs mode: "webhook"');
    try {
      await this.#api.call("setWebhook", {
        url,
        secret_token: this.#secret,
        allowed_updates: ["callback_query"],
        drop_pending_updates: dropPendingUpdates,
      });
    } catch (e) {
      throw toDomofonError(e, "setWebhook failed");
    }
  }

  // ---------------------------------------------------------------- store

  async #get(id: string): Promise<StoredRecord> {
    const rec = await this.#store.get(id);
    if (!rec) throw new DomofonError("unknown_id", `no request with id ${id}`);
    const r = await this.#expireIfDue(rec);
    if (this.#webhook) await r.done; // the invocation may end right after we return
    return r.rec;
  }

  /**
   * Runs after this instance moved a record out of "pending". In webhook mode waiters resolve
   * only after `effects` (the Telegram calls), since their invocation may end as soon as they do.
   */
  #finished(rec: StoredRecord, effects: Promise<unknown>): void {
    clearTimeout(this.#timers.get(rec.id));
    this.#timers.delete(rec.id);
    const d = snapshot(rec);
    const set = this.#waiters.get(rec.id);
    if (set) {
      const waiters = [...set];
      const resolve = () => {
        for (const w of waiters) w.resolve(snapshot(rec));
      };
      if (this.#webhook) void effects.then(resolve);
      else resolve();
    }
    try {
      this.#onDecision?.(d);
    } catch (e) {
      this.#log.error("domofon: onDecision threw", e);
    }
  }

  // ---------------------------------------------------------------- expiry

  #armExpiry(rec: StoredRecord): void {
    if (rec.expiresAt === undefined || rec.status !== "pending") return;
    clearTimeout(this.#timers.get(rec.id));
    const timer = setTimeout(() => {
      if (this.#timers.get(rec.id) === timer) this.#timers.delete(rec.id);
      this.#expireIfDue(rec).then(
        (r) => r.rec.status === "pending" && this.#running && this.#armExpiry(r.rec), // the delay was clamped
        (e) => this.#log.error(`domofon: failed to expire ${rec.id}`, e),
      );
    }, clampDelay(rec.expiresAt - Date.now()));
    (timer as { unref?: () => void }).unref?.();
    this.#timers.set(rec.id, timer);
  }

  async #expireIfDue(rec: StoredRecord): Promise<Expiry> {
    if (rec.status !== "pending" || rec.expiresAt === undefined || Date.now() < rec.expiresAt) {
      return { rec, expired: false, done: DONE };
    }
    const updated = await this.#store.decide(rec.id, rec.messageId, { status: "expired" });
    if (!updated) {
      // Someone else finished it first.
      return { rec: (await this.#store.get(rec.id)) ?? { ...rec, status: "expired" }, expired: false, done: DONE };
    }
    const done = this.#editStatus(updated.messageId, updated.caption, "⌛ Expired");
    this.#finished(updated, done);
    return { rec: updated, expired: true, done };
  }

  // ---------------------------------------------------------------- polling

  async #pollLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      let updates: TgUpdate[];
      const req = timeoutSignal(signal, POLL_FETCH_TIMEOUT_MS);
      try {
        updates = await this.#api.call<TgUpdate[]>(
          "getUpdates",
          { offset: this.#offset, timeout: POLL_TIMEOUT_S, allowed_updates: ["callback_query"] },
          req.signal,
        );
        attempt = 0;
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof TelegramError && (e.status === 401 || e.status === 409)) {
          this.#fatal(e);
          return;
        }
        const delay =
          e instanceof TelegramError && e.retryAfter !== undefined ? e.retryAfter * 1000 : backoff(attempt++);
        this.#log.warn(`domofon: getUpdates failed, retrying in ${Math.round(delay)}ms`, e);
        await sleep(delay, signal);
        continue;
      } finally {
        req.dispose();
      }

      for (const update of updates) {
        this.#offset = Math.max(this.#offset, update.update_id + 1);
        const q = callbackQueryOf(update);
        if (!q) continue;
        try {
          await this.#onCallback(q); // side effects run in the background
        } catch (e) {
          this.#log.error("domofon: failed to handle callback", e);
        }
      }
    }
  }

  #fatal(e: TelegramError): void {
    const code: DomofonErrorCode = e.status === 401 ? "unauthorized" : "conflict";
    const err = new DomofonError(code, `polling stopped: ${e.description}`, {
      status: e.status,
      description: e.description,
      cause: e,
    });
    this.#log.error(`domofon: ${err.message}`);
    this.#teardown();
    try {
      this.#onError?.(err);
    } catch (cbErr) {
      this.#log.error("domofon: onError threw", cbErr);
    }
  }

  /** Records the press. Returns the Telegram side effects it started (they never reject). */
  async #onCallback(q: TgCallbackQuery): Promise<Promise<void>[]> {
    const msg = q.message;
    if (!msg || msg.chat.id !== this.#chatId) {
      this.#log.debug(`domofon: ignoring callback from chat ${msg?.chat.id}`);
      return [];
    }
    const match = CALLBACK_RE.exec(q.data ?? "");
    let rec = match ? await this.#store.get(match[2]!) : undefined;

    // An evicted id can be reused, so the message must match too.
    if (!match || !rec || rec.messageId !== msg.message_id) {
      return [
        this.#answer(q.id, "This request no longer exists"),
        this.#editStatus(msg.message_id, truncate(msg.caption ?? "", CAPTION_BODY_LIMIT), "❔ Request no longer exists"),
      ];
    }

    const expiry = await this.#expireIfDue(rec);
    rec = expiry.rec;
    const effects = [expiry.done];
    if (rec.status === "pending") {
      const status = match[1] === "a" ? "approved" : "declined";
      const by: NonNullable<StoredRecord["decidedBy"]> = { userId: q.from.id };
      if (q.from.username) by.username = q.from.username;
      const updated = await this.#store.decide(rec.id, rec.messageId, { status, decidedBy: by, decidedAt: Date.now() });
      if (updated) {
        const who = q.from.username ? `@${q.from.username}` : q.from.first_name ?? String(q.from.id);
        effects.push(
          this.#answer(q.id, status === "approved" ? "Approved" : "Declined"),
          this.#editStatus(updated.messageId, updated.caption, `${status === "approved" ? "✅ Approved" : "❌ Declined"} by ${who}`),
        );
        this.#finished(updated, Promise.all(effects));
        return effects;
      }
      // Another press (or the expiry) got there first.
      rec = (await this.#store.get(rec.id)) ?? rec;
    }
    effects.push(this.#answer(q.id, rec.status === "expired" ? "This request has expired" : "Already decided"));
    return effects;
  }

  // ---------------------------------------------------------------- Telegram side effects (never throw)

  async #answer(callbackQueryId: string, text: string): Promise<void> {
    try {
      await this.#api.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
    } catch (e) {
      this.#log.warn("domofon: answerCallbackQuery failed", e);
    }
  }

  /** Appends a bold status line to the caption and removes the buttons. */
  async #editStatus(messageId: number, caption: string, status: string): Promise<void> {
    const body = caption ? `${escapeHtml(caption)}\n\n` : "";
    try {
      await this.#api.call("editMessageCaption", {
        chat_id: this.#chatId,
        message_id: messageId,
        caption: `${body}<b>${escapeHtml(status)}</b>`,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [] },
      });
    } catch (e) {
      if (e instanceof TelegramError && /message is not modified/i.test(e.description)) return;
      this.#log.warn(`domofon: editMessageCaption failed for message ${messageId}`, e);
    }
  }

  async #deleteMessage(messageId: number): Promise<void> {
    try {
      await this.#api.call("deleteMessage", { chat_id: this.#chatId, message_id: messageId });
    } catch (e) {
      this.#log.warn(`domofon: deleteMessage failed for message ${messageId}`, e);
    }
  }
}

// ---------------------------------------------------------------- helpers

function keyboard(id: string) {
  return {
    inline_keyboard: [
      [
        { text: "✅ Approve", callback_data: `a:${id}` },
        { text: "❌ Decline", callback_data: `d:${id}` },
      ],
    ],
  };
}

function snapshot(rec: StoredRecord): Decision {
  const d: Decision = { id: rec.id, status: rec.status, createdAt: new Date(rec.createdAt) };
  if (rec.decidedBy) d.decidedBy = { ...rec.decidedBy };
  if (rec.decidedAt !== undefined) d.decidedAt = new Date(rec.decidedAt);
  if (rec.expiresAt !== undefined) d.expiresAt = new Date(rec.expiresAt);
  if (rec.meta) d.meta = rec.meta;
  return d;
}

function duplicate(id: string): DomofonError {
  return new DomofonError("duplicate_id", `id ${id} is already in use`);
}

function toDomofonError(e: unknown, message: string, fallback: DomofonErrorCode = "telegram"): DomofonError {
  if (e instanceof DomofonError) return e;
  if (e instanceof TelegramError) {
    const code = e.status === 401 ? "unauthorized" : e.status === 409 ? "conflict" : fallback;
    return new DomofonError(code, `${message}: ${e.description}`, {
      status: e.status,
      description: e.description,
      cause: e,
    });
  }
  return new DomofonError(fallback, `${message}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
}

/** Web Crypto where it's global (Node 19+, Bun, Workers, Deno); node:crypto on Node 18. */
async function randomId(): Promise<string> {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (webCrypto?.randomUUID) return webCrypto.randomUUID();
  const specifier = "node:crypto"; // not a literal, so bundlers for other runtimes leave it alone
  const nodeCrypto = (await import(specifier)) as { randomUUID: () => string };
  return nodeCrypto.randomUUID();
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Picks the callback query out of an untrusted update, or undefined if it has none or is malformed. */
function callbackQueryOf(update: unknown): TgCallbackQuery | undefined {
  if (!isObject(update)) return undefined;
  const q = update.callback_query;
  if (!isObject(q) || typeof q.id !== "string" || !isObject(q.from) || typeof q.from.id !== "number") return undefined;
  const out: TgCallbackQuery = { id: q.id, from: { id: q.from.id } };
  if (typeof q.from.username === "string") out.from.username = q.from.username;
  if (typeof q.from.first_name === "string") out.from.first_name = q.from.first_name;
  if (typeof q.data === "string") out.data = q.data;
  const m = q.message;
  if (isObject(m) && typeof m.message_id === "number" && isObject(m.chat) && typeof m.chat.id === "number") {
    out.message = { message_id: m.message_id, chat: { id: m.chat.id } };
    if (typeof m.caption === "string") out.message.caption = m.caption;
  }
  return out;
}

/** Compares without exiting early on the first differing character. */
function safeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

function clampDelay(ms: number): number {
  return Math.min(Math.max(ms, 0), MAX_TIMER_MS);
}

/** Ensures a video/* MIME type (sniffing raw bytes) and picks the filename extension from it. */
async function toVideoBlob(video: VideoInput): Promise<{ blob: Blob; ext: string }> {
  let blob = video instanceof Blob ? video : new Blob([video as Uint8Array<ArrayBuffer>]);
  let type = blob.type.toLowerCase();
  if (!type.startsWith("video/")) {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    type = sniffVideoType(head);
    blob = new Blob([blob], { type });
  }
  const ext = type.includes("webm") ? "webm" : type.includes("quicktime") ? "mov" : "mp4";
  return { blob, ext };
}

function sniffVideoType(head: Uint8Array): string {
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "video/webm";
  const brand = String.fromCharCode(...head.subarray(4, 12));
  if (brand.startsWith("ftypqt")) return "video/quicktime";
  return "video/mp4";
}

function backoff(attempt: number): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  return base / 2 + Math.random() * (base / 2);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A signal that aborts with `parent` or after `ms`. (AbortSignal.any needs Node 20.) */
function timeoutSignal(parent: AbortSignal, ms: number): { signal: AbortSignal; dispose: () => void } {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(parent.reason);
  const t = setTimeout(() => ctrl.abort(new Error(`request timed out after ${ms}ms`)), ms);
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctrl.signal,
    dispose: () => {
      clearTimeout(t);
      parent.removeEventListener("abort", onAbort);
    },
  };
}

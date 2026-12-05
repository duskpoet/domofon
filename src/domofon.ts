import { randomUUID } from "node:crypto";
import { CAPTION_BODY_LIMIT, defaultCaption, escapeHtml, truncate, type CaptionInput } from "./caption.js";
import { DomofonError, type DomofonErrorCode } from "./errors.js";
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
  /** Pending requests expire after this many ms. Default: never. */
  ttlMs?: number;
  /** Called on fatal poll errors (401 unauthorized, 409 conflict); the loop has already stopped. */
  onError?: (err: DomofonError) => void;
  /** Default: console. */
  logger?: Logger;
  /** Keep finished records this long. Default 1h. */
  retainMs?: number;
  /** Cap on finished records; the oldest are dropped first. Default 1000. */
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

export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const CALLBACK_RE = /^([ad]):([A-Za-z0-9_-]{1,48})$/;
const POLL_TIMEOUT_S = 30;
const POLL_FETCH_TIMEOUT_MS = (POLL_TIMEOUT_S + 15) * 1000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;

type Timer = ReturnType<typeof setTimeout>;

interface Rec extends Decision {
  messageId: number;
  /** Plain-text caption as sent (before escaping). */
  caption: string;
  timer?: Timer;
}

interface Waiter {
  resolve: (d: Decision) => void;
  reject: (e: unknown) => void;
}

export function createDomofon(options: DomofonOptions): Domofon {
  return new Domofon(options);
}

export class Domofon {
  readonly #api: TelegramApi;
  readonly #chatId: number;
  readonly #ttlMs: number | undefined;
  readonly #retainMs: number;
  readonly #maxRecords: number;
  readonly #onError: ((err: DomofonError) => void) | undefined;
  readonly #log: Logger;
  readonly #caption: (req: CaptionInput) => string;

  readonly #records = new Map<string, Rec>();
  /** Finished ids in finish order -> finish time (ms). */
  readonly #finished = new Map<string, number>();
  /** Ids whose upload is in flight, so a concurrent request can't take them. */
  readonly #reserved = new Set<string>();
  readonly #waiters = new Map<string, Set<Waiter>>();

  #running = false;
  #starting: Promise<void> | undefined;
  #stopping: Promise<void> | undefined;
  #abort: AbortController | undefined;
  #loop: Promise<void> | undefined;
  #offset = 0;

  constructor(options: DomofonOptions) {
    this.#api = new TelegramApi(options.token, options.apiBase ?? "https://api.telegram.org");
    this.#chatId = options.chatId;
    this.#ttlMs = options.ttlMs;
    this.#retainMs = options.retainMs ?? 60 * 60 * 1000;
    this.#maxRecords = options.maxRecords ?? 1000;
    this.#onError = options.onError;
    this.#log = options.logger ?? console;
    this.#caption = options.caption ?? defaultCaption;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Validates the token (getMe), removes any webhook, then starts the poll loop. */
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
      await this.#api.call("deleteWebhook", { drop_pending_updates: false });
    } catch (e) {
      throw toDomofonError(e, "start failed");
    }
    this.#running = true;
    const abort = (this.#abort = new AbortController());
    this.#loop = this.#pollLoop(abort.signal);
    for (const rec of this.#records.values()) this.#armExpiry(rec);
    this.#log.info("domofon: started");
  }

  /** Stops the loop, rejects pending wait() calls with "stopped" and acks the last update offset. */
  async stop(): Promise<void> {
    if (this.#starting) await this.#starting.catch(() => {});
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
    for (const rec of this.#records.values()) {
      clearTimeout(rec.timer);
      rec.timer = undefined;
    }
    for (const [id, set] of this.#waiters) {
      for (const w of [...set]) w.reject(new DomofonError("stopped", `stopped while waiting for ${id}`));
    }
    this.#waiters.clear();
  }

  // ---------------------------------------------------------------- public API

  /** Uploads the clip with Approve / Decline buttons. Resolves once Telegram has accepted it. */
  async request(video: VideoInput, id?: string, meta?: Record<string, unknown>): Promise<Decision> {
    this.#sweep();
    if (!this.#running) throw new DomofonError("not_started", "call start() before request()");
    if (id === undefined) {
      id = randomUUID();
    } else if (typeof id !== "string" || !ID_RE.test(id)) {
      throw new DomofonError("invalid_id", "id must match ^[A-Za-z0-9_-]{1,48}$");
    }
    if (this.#records.has(id) || this.#reserved.has(id)) {
      throw new DomofonError("duplicate_id", `id ${id} is already in use`);
    }
    const size = video instanceof Blob ? video.size : video.byteLength;
    if (size > MAX_VIDEO_BYTES) {
      throw new DomofonError("too_large", `video is ${size} bytes; the limit is ${MAX_VIDEO_BYTES}`);
    }

    this.#reserved.add(id);
    try {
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

      const rec: Rec = { id, status: "pending", createdAt, messageId: message.message_id, caption };
      if (this.#ttlMs !== undefined) rec.expiresAt = new Date(createdAt.getTime() + this.#ttlMs);
      if (meta) rec.meta = meta;
      this.#records.set(id, rec);
      if (this.#running) this.#armExpiry(rec);
      return snapshot(rec);
    } finally {
      this.#reserved.delete(id);
    }
  }

  /** Current decision; does not block. */
  async check(id: string): Promise<Decision> {
    return snapshot(this.#get(id));
  }

  /** Resolves on approved / declined / expired. */
  async wait(id: string, { timeoutMs, signal }: WaitOptions = {}): Promise<Decision> {
    const rec = this.#get(id);
    if (rec.status !== "pending") return snapshot(rec);
    if (signal?.aborted) throw signal.reason;
    if (!this.#running) throw new DomofonError("stopped", "domofon is not running");

    return new Promise<Decision>((resolve, reject) => {
      let set = this.#waiters.get(id);
      if (!set) this.#waiters.set(id, (set = new Set()));
      let timer: Timer | undefined;
      const onAbort = () => waiter.reject(signal!.reason);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        set.delete(waiter);
        if (set.size === 0 && this.#waiters.get(id) === set) this.#waiters.delete(id);
      };
      const waiter: Waiter = {
        resolve: (d) => (cleanup(), resolve(d)),
        reject: (e) => (cleanup(), reject(e)),
      };
      set.add(waiter);
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => waiter.reject(new DomofonError("timeout", `no decision for ${id} within ${timeoutMs}ms`)),
          Math.min(Math.max(timeoutMs, 0), MAX_TIMER_MS),
        );
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ---------------------------------------------------------------- store

  #get(id: string): Rec {
    this.#sweep();
    const rec = this.#records.get(id);
    if (!rec) throw new DomofonError("unknown_id", `no request with id ${id}`);
    this.#expireIfDue(rec);
    return rec;
  }

  /** Evicts finished records older than retainMs, then the oldest beyond maxRecords. */
  #sweep(): void {
    const now = Date.now();
    for (const [id, finishedAt] of this.#finished) {
      if (now - finishedAt < this.#retainMs && this.#finished.size <= this.#maxRecords) break;
      this.#finished.delete(id);
      this.#records.delete(id);
    }
  }

  #finish(rec: Rec, status: Exclude<Status, "pending">, by?: Decision["decidedBy"]): void {
    rec.status = status;
    if (by) {
      rec.decidedBy = by;
      rec.decidedAt = new Date();
    }
    clearTimeout(rec.timer);
    rec.timer = undefined;
    this.#finished.set(rec.id, Date.now());
    const set = this.#waiters.get(rec.id);
    if (set) {
      const d = snapshot(rec);
      for (const w of [...set]) w.resolve(d);
    }
    this.#sweep();
  }

  // ---------------------------------------------------------------- expiry

  #armExpiry(rec: Rec): void {
    if (!rec.expiresAt || rec.status !== "pending") return;
    clearTimeout(rec.timer);
    const delay = rec.expiresAt.getTime() - Date.now();
    rec.timer = setTimeout(() => {
      rec.timer = undefined;
      if (!this.#expireIfDue(rec)) this.#armExpiry(rec); // delay was clamped to MAX_TIMER_MS
    }, Math.min(Math.max(delay, 0), MAX_TIMER_MS));
    (rec.timer as { unref?: () => void }).unref?.();
  }

  #expireIfDue(rec: Rec): boolean {
    if (rec.status !== "pending" || !rec.expiresAt || Date.now() < rec.expiresAt.getTime()) return false;
    this.#finish(rec, "expired");
    void this.#editStatus(rec.messageId, rec.caption, "⌛ Expired");
    return true;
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
        if (!update.callback_query) continue;
        try {
          this.#onCallback(update.callback_query);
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

  #onCallback(q: TgCallbackQuery): void {
    const msg = q.message;
    if (!msg || msg.chat.id !== this.#chatId) {
      this.#log.debug(`domofon: ignoring callback from chat ${msg?.chat.id}`);
      return;
    }
    this.#sweep();
    const match = CALLBACK_RE.exec(q.data ?? "");
    const rec = match ? this.#records.get(match[2]!) : undefined;

    // An evicted id can be reused, so the message must match too.
    if (!match || !rec || rec.messageId !== msg.message_id) {
      void this.#answer(q.id, "This request no longer exists");
      void this.#editStatus(msg.message_id, truncate(msg.caption ?? "", CAPTION_BODY_LIMIT), "❔ Request no longer exists");
      return;
    }

    this.#expireIfDue(rec);
    if (rec.status !== "pending") {
      void this.#answer(q.id, rec.status === "expired" ? "This request has expired" : "Already decided");
      return;
    }

    const status = match[1] === "a" ? "approved" : "declined";
    const by: Decision["decidedBy"] = { userId: q.from.id };
    if (q.from.username) by.username = q.from.username;
    this.#finish(rec, status, by);

    const who = q.from.username ? `@${q.from.username}` : q.from.first_name ?? String(q.from.id);
    void this.#answer(q.id, status === "approved" ? "Approved" : "Declined");
    void this.#editStatus(rec.messageId, rec.caption, `${status === "approved" ? "✅ Approved" : "❌ Declined"} by ${who}`);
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

function snapshot(rec: Rec): Decision {
  const d: Decision = { id: rec.id, status: rec.status, createdAt: rec.createdAt };
  if (rec.decidedBy) d.decidedBy = { ...rec.decidedBy };
  if (rec.decidedAt) d.decidedAt = rec.decidedAt;
  if (rec.expiresAt) d.expiresAt = rec.expiresAt;
  if (rec.meta) d.meta = rec.meta;
  return d;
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

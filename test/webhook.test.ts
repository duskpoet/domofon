import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createDomofon,
  DomofonError,
  type Decision,
  type Domofon,
  type DomofonOptions,
  type DomofonStore,
  type Outcome,
  type StoredRecord,
} from "../src/index.js";
import { startMockBot, type MockBot } from "./mock-bot.js";

const CHAT = 42;
const SECRET = "s3cret_token-1";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const clip = () => new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])], { type: "video/webm" });

/** A store that keeps only JSON strings, as a KV or Durable Object storage would. */
class JsonStore implements DomofonStore {
  readonly data = new Map<string, string>();
  async get(id: string) {
    const s = this.data.get(id);
    return s === undefined ? undefined : (JSON.parse(s) as StoredRecord);
  }
  async create(rec: StoredRecord) {
    if (this.data.has(rec.id)) return false;
    this.data.set(rec.id, JSON.stringify(rec));
    return true;
  }
  async decide(id: string, messageId: number, outcome: Outcome) {
    const rec = await this.get(id);
    if (!rec || rec.status !== "pending" || rec.messageId !== messageId) return undefined;
    const next = { ...rec, ...outcome };
    this.data.set(id, JSON.stringify(next));
    return next;
  }
  async listPending() {
    return [...this.data.values()].map((s) => JSON.parse(s) as StoredRecord).filter((r) => r.status === "pending");
  }
}

let bot: MockBot;
let doors: Domofon[] = [];

function make(opts: Partial<DomofonOptions> = {}): Domofon {
  const door = createDomofon({
    token: bot.token,
    chatId: CHAT,
    apiBase: bot.url,
    logger: quiet,
    mode: "webhook",
    webhookSecret: SECRET,
    ...opts,
  });
  doors.push(door);
  return door;
}

function webhookRequest(body: unknown, { secret = SECRET, method = "POST" } = {}): Request {
  const init: RequestInit = { method, headers: { "x-telegram-bot-api-secret-token": secret, "content-type": "application/json" } };
  if (method === "POST") init.body = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("https://example.test/telegram", init);
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof DomofonError ? e.code : `other: ${e}`;
  }
}

beforeEach(() => {
  bot = startMockBot({ chatId: CHAT });
});

afterEach(async () => {
  for (const d of doors) await d.stop();
  doors = [];
  await bot.stop();
});

describe("webhook mode", () => {
  test("needs a valid webhookSecret", () => {
    expect(() => make({ webhookSecret: undefined })).toThrow(TypeError);
    expect(() => make({ webhookSecret: "has space" })).toThrow(TypeError);
  });

  test("start only checks the token; nothing ever polls or deletes the webhook", async () => {
    const door = make();
    await door.start();
    await door.request(clip(), "x");
    await door.handleUpdate(bot.pressUpdate(1, "a:x"));
    expect((await door.check("x")).status).toBe("approved");
    await door.stop();
    expect(bot.calls).toEqual(["getMe", "sendVideo", "answerCallbackQuery", "editMessageCaption"]);
  });

  test("works without start()", async () => {
    const door = make();
    await door.request(clip(), "x");
    expect((await door.check("x")).status).toBe("pending");
  });

  test("setWebhook sends the secret and only callback queries", async () => {
    await make().setWebhook("https://example.test/telegram");
    expect(bot.webhook).toEqual({
      url: "https://example.test/telegram",
      secret_token: SECRET,
      allowed_updates: ["callback_query"],
      drop_pending_updates: false,
    });
    const polling = createDomofon({ token: bot.token, chatId: CHAT, apiBase: bot.url, logger: quiet });
    await expect(polling.setWebhook("https://example.test/telegram")).rejects.toThrow(TypeError);
  });

  test("handleWebhook: method, secret and body are checked", async () => {
    const door = make();
    await door.request(clip(), "x");
    expect((await door.handleWebhook(webhookRequest(null, { method: "GET" }))).status).toBe(405);
    expect((await door.handleWebhook(webhookRequest(bot.pressUpdate(1, "a:x"), { secret: "wrong" }))).status).toBe(401);
    const noHeader = new Request("https://example.test/telegram", { method: "POST", body: "{}" });
    expect((await door.handleWebhook(noHeader)).status).toBe(401);
    expect((await door.handleWebhook(webhookRequest("{not json"))).status).toBe(400);
    expect((await door.check("x")).status).toBe("pending");
    expect(bot.answers).toHaveLength(0);

    expect((await door.handleWebhook(webhookRequest(bot.pressUpdate(1, "a:x")))).status).toBe(200);
    expect((await door.check("x")).status).toBe("approved");
  });

  test("verifyWebhook", () => {
    const door = make();
    expect(door.verifyWebhook(webhookRequest({}))).toBe(true);
    expect(door.verifyWebhook(webhookRequest({}, { secret: SECRET + "x" }))).toBe(false);
    expect(door.verifyWebhook(webhookRequest({}, { secret: "" }))).toBe(false);
  });

  test("a store failure makes handleWebhook answer 500, so Telegram retries", async () => {
    const store = new JsonStore();
    const door = make({ store });
    await door.request(clip(), "x");
    store.decide = async () => {
      throw new Error("db down");
    };
    expect((await door.handleWebhook(webhookRequest(bot.pressUpdate(1, "a:x")))).status).toBe(500);
  });
});

describe("handleUpdate", () => {
  test("approve: decision stored, callback answered, caption edited before it resolves", async () => {
    const door = make();
    await door.request(clip(), "x");
    const waiting = door.wait("x");
    await door.handleUpdate(bot.pressUpdate(1, "a:x", { from: { id: 7, username: "owner" } }));
    expect(bot.answers.at(-1)!.text).toBe("Approved");
    expect(bot.messages.get(1)!.caption).toContain("Approved by @owner");
    expect(bot.messages.get(1)!.replyMarkup!.inline_keyboard).toEqual([]);
    const d = await waiting;
    expect(d).toMatchObject({ status: "approved", decidedBy: { userId: 7, username: "owner" } });
    expect(d.decidedAt).toBeInstanceOf(Date);
  });

  test("decline, then a duplicate press is 'Already decided'", async () => {
    const door = make();
    await door.request(clip(), "x");
    await door.handleUpdate(bot.pressUpdate(1, "d:x"));
    await door.handleUpdate(bot.pressUpdate(1, "a:x"));
    expect(bot.answers.map((a) => a.text)).toEqual(["Declined", "Already decided"]);
    expect((await door.check("x")).status).toBe("declined");
  });

  test("two deliveries racing: the first press wins", async () => {
    const door = make();
    await door.request(clip(), "x");
    await Promise.all([door.handleUpdate(bot.pressUpdate(1, "a:x")), door.handleUpdate(bot.pressUpdate(1, "d:x"))]);
    expect((await door.check("x")).status).toBe("approved");
    expect(bot.answers.map((a) => a.text).sort()).toEqual(["Already decided", "Approved"]);
  });

  test("unknown id: answered and buttons removed", async () => {
    const door = make();
    await door.request(clip(), "x");
    await door.handleUpdate(bot.pressUpdate(1, "a:other"));
    expect(bot.answers[0]!.text).toBe("This request no longer exists");
    expect(bot.messages.get(1)!.caption).toContain("Request no longer exists");
    expect((await door.check("x")).status).toBe("pending");
  });

  test("expired record: the press is refused and the request expires", async () => {
    const door = make({ ttlMs: 30 });
    await door.request(clip(), "x");
    await Bun.sleep(50);
    await door.handleUpdate(bot.pressUpdate(1, "a:x"));
    expect(bot.answers[0]!.text).toBe("This request has expired");
    expect(bot.messages.get(1)!.caption).toContain("Expired");
    expect((await door.check("x")).status).toBe("expired");
  });

  test("wrong chat is ignored completely", async () => {
    const door = make();
    await door.request(clip(), "x");
    await door.handleUpdate(bot.pressUpdate(1, "a:x", { chatId: 999 }));
    expect(bot.answers).toHaveLength(0);
    expect(bot.calls).not.toContain("editMessageCaption");
    expect((await door.check("x")).status).toBe("pending");
  });

  test("malformed and unrelated updates are ignored", async () => {
    const door = make();
    await door.request(clip(), "x");
    for (const u of [null, 1, "x", {}, { message: { text: "hi" } }, { callback_query: { id: "1", data: "a:x" } }]) {
      await door.handleUpdate(u);
    }
    expect(bot.answers).toHaveLength(0);
    expect((await door.check("x")).status).toBe("pending");
  });

  test("onDecision gets every decision this instance records", async () => {
    const seen: Decision[] = [];
    const door = make({ ttlMs: 30, onDecision: (d) => seen.push(d) });
    await door.request(clip(), "a");
    await door.request(clip(), "b");
    await door.handleUpdate(bot.pressUpdate(1, "a:a"));
    await Bun.sleep(50);
    await door.sweep();
    expect(seen.map((d) => [d.id, d.status])).toEqual([
      ["a", "approved"],
      ["b", "expired"],
    ]);
  });
});

describe("expiry without timers", () => {
  test("check() expires a due request and edits the caption before resolving", async () => {
    const door = make({ ttlMs: 30 });
    await door.request(clip(), "x");
    expect((await door.check("x")).status).toBe("pending");
    await Bun.sleep(50);
    expect((await door.check("x")).status).toBe("expired");
    expect(bot.messages.get(1)!.caption).toContain("⌛ Expired");
  });

  test("nothing expires on its own in webhook mode", async () => {
    const door = make({ ttlMs: 30 });
    await door.request(clip(), "x");
    await Bun.sleep(80);
    expect(bot.calls).not.toContain("editMessageCaption");
    expect((await door.check("x")).status).toBe("expired");
  });

  test("wait() resolves at expiry", async () => {
    const door = make({ ttlMs: 50 });
    await door.request(clip(), "x");
    expect((await door.wait("x", { timeoutMs: 1000 })).status).toBe("expired");
    expect(bot.messages.get(1)!.caption).toContain("⌛ Expired");
  });

  test("sweep() expires only due requests and edits their captions", async () => {
    const door = make({ ttlMs: 30 });
    await door.request(clip(), "old");
    await door.request(clip(), "decided");
    await door.handleUpdate(bot.pressUpdate(2, "a:decided"));
    await Bun.sleep(50);
    await door.request(clip(), "new");

    const expired = await door.sweep();
    expect(expired.map((d) => [d.id, d.status])).toEqual([["old", "expired"]]);
    expect(bot.messages.get(1)!.caption).toContain("⌛ Expired");
    expect(bot.messages.get(3)!.caption).not.toContain("Expired");
    expect((await door.check("decided")).status).toBe("approved");
    expect((await door.check("new")).status).toBe("pending");
    expect(await door.sweep()).toEqual([]);
  });

  test("sweep() without ttlMs does nothing", async () => {
    const door = make();
    await door.request(clip(), "x");
    expect(await door.sweep()).toEqual([]);
  });
});

describe("stores", () => {
  test("records round-trip through JSON; instances sharing a store see each other's decisions", async () => {
    const store = new JsonStore();
    const visitor = make({ store, ttlMs: 60_000 }); // e.g. the invocation that received the clip
    const telegram = make({ store, ttlMs: 60_000 }); // the invocation that received the webhook

    const req = await visitor.request(clip(), "x", { name: "Alice", n: 1 });
    expect(JSON.parse(store.data.get("x")!)).toMatchObject({ id: "x", status: "pending", messageId: 1, meta: { name: "Alice", n: 1 } });

    expect((await telegram.handleWebhook(webhookRequest(bot.pressUpdate(1, "a:x", { from: { id: 7, username: "owner" } })))).status).toBe(200);
    const d = await visitor.check("x");
    expect(d).toMatchObject({ id: "x", status: "approved", decidedBy: { userId: 7, username: "owner" }, meta: { name: "Alice", n: 1 } });
    expect(d.createdAt).toEqual(req.createdAt);
    expect(d.expiresAt).toEqual(req.expiresAt!);
    expect(d.decidedAt).toBeInstanceOf(Date);

    await visitor.handleUpdate(bot.pressUpdate(1, "d:x"));
    expect(bot.answers.at(-1)!.text).toBe("Already decided");
    expect(await code(telegram.request(clip(), "x"))).toBe("duplicate_id");
  });

  test("two instances uploading the same id: one wins, the loser's message is deleted", async () => {
    const store = new JsonStore();
    const [a, b] = [make({ store }), make({ store })];
    const results = await Promise.all([code(a.request(clip(), "same")), code(b.request(clip(), "same"))]);
    expect(results.sort()).toEqual(["duplicate_id", "resolved"]);
    expect(bot.calls).toContain("deleteMessage");
    expect(bot.messages.size).toBe(1);
    const kept = [...bot.messages.values()][0]!;
    expect((await a.check("same")).status).toBe("pending");
    await a.handleUpdate(bot.pressUpdate(kept.message_id, "a:same"));
    expect((await b.check("same")).status).toBe("approved");
  });

  test("polling mode works with a custom store and re-arms expiry from it on start", async () => {
    const store = new JsonStore();
    const first = make({ store, mode: "polling", ttlMs: 150 });
    await first.start();
    await first.request(clip(), "x");
    await first.stop();

    const second = make({ store, mode: "polling", ttlMs: 150 });
    await second.start();
    expect((await second.wait("x", { timeoutMs: 2000 })).status).toBe("expired");
  });
});

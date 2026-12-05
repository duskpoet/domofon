import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDomofon, DomofonError, type Domofon, type DomofonOptions } from "../src/index.js";
import { startMockBot, type MockBot } from "./mock-bot.js";

const CHAT = 42;
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const clip = () => new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])], { type: "video/webm" });

let bot: MockBot;
let door: Domofon;

function make(opts: Partial<DomofonOptions> = {}): Domofon {
  door = createDomofon({ token: bot.token, chatId: CHAT, apiBase: bot.url, logger: quiet, ...opts });
  return door;
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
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
  await door?.stop();
  await bot.stop();
});

describe("lifecycle", () => {
  test("start validates the token and removes the webhook", async () => {
    await make().start();
    expect(bot.calls.slice(0, 2)).toEqual(["getMe", "deleteWebhook"]);
  });

  test("bad token: start throws unauthorized", async () => {
    make({ token: "bad" });
    expect(await code(door.start())).toBe("unauthorized");
  });

  test("request before start throws not_started", async () => {
    expect(await code(make().request(clip()))).toBe("not_started");
  });
});

describe("request → press → wait", () => {
  test("approve", async () => {
    await make().start();
    const req = await door.request(clip(), "door-1", { ip: "1.2.3.4" });
    expect(req.status).toBe("pending");

    const msg = bot.messages.get(1)!;
    expect(msg.chatId).toBe(CHAT);
    expect(msg.video.name).toBe("door-1.webm");
    expect(msg.caption).toContain("Request door-1");
    expect(msg.caption).toContain("ip: 1.2.3.4");
    expect(msg.replyMarkup!.inline_keyboard[0]!.map((b) => b.callback_data)).toEqual(["a:door-1", "d:door-1"]);

    const waiting = door.wait("door-1");
    bot.press(1, "a:door-1", { from: { id: 7, username: "owner" } });
    const d = await waiting;
    expect(d.status).toBe("approved");
    expect(d.decidedBy).toEqual({ userId: 7, username: "owner" });
    expect(d.decidedAt).toBeInstanceOf(Date);
    expect((await door.check("door-1")).status).toBe("approved");

    await until(() => msg.caption.includes("Approved by @owner"));
    expect(msg.replyMarkup!.inline_keyboard).toEqual([]);
    expect(bot.answers.at(-1)!.text).toBe("Approved");
  });

  test("decline, then a stale press is answered 'Already decided'", async () => {
    await make().start();
    await door.request(clip(), "x");
    bot.press(1, "d:x");
    expect((await door.wait("x")).status).toBe("declined");
    bot.press(1, "a:x");
    await until(() => bot.answers.length === 2);
    expect(bot.answers[1]!.text).toBe("Already decided");
    expect((await door.check("x")).status).toBe("declined");
  });

  test("generated ids are UUIDs; Uint8Array input is sniffed", async () => {
    await make().start();
    const mp4 = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom")]);
    const { id } = await door.request(mp4);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(bot.messages.get(1)!.video).toMatchObject({ name: `${id}.mp4`, type: "video/mp4" });
  });
});

describe("validation", () => {
  test("invalid, duplicate, too large, unknown", async () => {
    await make().start();
    expect(await code(door.request(clip(), "has space"))).toBe("invalid_id");
    expect(await code(door.request(clip(), "x".repeat(49)))).toBe("invalid_id");
    await door.request(clip(), "dup");
    expect(await code(door.request(clip(), "dup"))).toBe("duplicate_id");
    const big = { size: 50 * 1024 * 1024 + 1 } as Blob;
    Object.setPrototypeOf(big, Blob.prototype);
    expect(await code(door.request(big, "big"))).toBe("too_large");
    expect(await code(door.check("nope"))).toBe("unknown_id");
    expect(await code(door.wait("nope"))).toBe("unknown_id");
  });

  test("concurrent requests with the same id: one wins", async () => {
    await make().start();
    const results = await Promise.all([code(door.request(clip(), "same")), code(door.request(clip(), "same"))]);
    expect(results.sort()).toEqual(["duplicate_id", "resolved"]);
  });

  test("upload failure throws telegram and stores nothing", async () => {
    await make().start();
    bot.fail("sendVideo", { status: 400, description: "Bad Request: wrong file" });
    const err = await door.request(clip(), "f").catch((e) => e);
    expect(err).toBeInstanceOf(DomofonError);
    expect(err).toMatchObject({ code: "telegram", status: 400, description: "Bad Request: wrong file" });
    expect(await code(door.check("f"))).toBe("unknown_id");
  });
});

describe("callbacks", () => {
  test("foreign chat is ignored", async () => {
    await make().start();
    await door.request(clip(), "x");
    bot.press(1, "a:x", { chatId: 999 });
    await Bun.sleep(300);
    expect((await door.check("x")).status).toBe("pending");
    expect(bot.answers).toHaveLength(0);
  });

  test("unknown id: answered and buttons removed", async () => {
    await make().start();
    await door.request(clip(), "x");
    bot.press(1, "a:other");
    await until(() => bot.answers.length === 1);
    expect(bot.answers[0]!.text).toBe("This request no longer exists");
    await until(() => bot.messages.get(1)!.caption.includes("Request no longer exists"));
    expect(bot.messages.get(1)!.replyMarkup!.inline_keyboard).toEqual([]);
    expect((await door.check("x")).status).toBe("pending");
  });

  test("a press on another message with the same id doesn't decide", async () => {
    await make().start();
    await door.request(clip(), "x"); // message 1
    bot.press(99, "a:x");
    await until(() => bot.answers.length === 1);
    expect((await door.check("x")).status).toBe("pending");
  });
});

describe("expiry", () => {
  test("pending request expires; later presses change nothing", async () => {
    await make({ ttlMs: 100 }).start();
    const req = await door.request(clip(), "x");
    expect(req.expiresAt!.getTime() - req.createdAt.getTime()).toBe(100);
    expect((await door.wait("x")).status).toBe("expired");
    await until(() => bot.messages.get(1)!.caption.includes("Expired"));
    bot.press(1, "a:x");
    await until(() => bot.answers.length === 1);
    expect(bot.answers[0]!.text).toBe("This request has expired");
    expect((await door.check("x")).status).toBe("expired");
  });
});

describe("wait", () => {
  test("timeout", async () => {
    await make().start();
    await door.request(clip(), "x");
    expect(await code(door.wait("x", { timeoutMs: 50 }))).toBe("timeout");
  });

  test("abort rethrows signal.reason", async () => {
    await make().start();
    await door.request(clip(), "x");
    const ctrl = new AbortController();
    const p = door.wait("x", { signal: ctrl.signal });
    const reason = new Error("tab closed");
    ctrl.abort(reason);
    expect(await p.catch((e) => e)).toBe(reason);
  });

  test("stop rejects waiters with stopped; records stay", async () => {
    await make().start();
    await door.request(clip(), "x");
    const p = code(door.wait("x"));
    await door.stop();
    expect(await p).toBe("stopped");
    expect((await door.check("x")).status).toBe("pending");
    expect(await code(door.wait("x"))).toBe("stopped");
    expect(await code(door.request(clip()))).toBe("not_started");
  });
});

describe("poll loop errors", () => {
  test("429 and 5xx are retried", async () => {
    bot.fail("getUpdates", { status: 429, description: "Too Many Requests", retry_after: 0 }, { status: 502, description: "Bad Gateway" });
    await make().start();
    await door.request(clip(), "x");
    bot.press(1, "a:x");
    expect((await door.wait("x", { timeoutMs: 4000 })).status).toBe("approved");
  });

  test("409 is fatal: onError(conflict), waiters rejected", async () => {
    const errors: DomofonError[] = [];
    await make({ onError: (e) => errors.push(e) }).start();
    await door.request(clip(), "x");
    const p = door.wait("x");
    bot.fail("getUpdates", { status: 409, description: "Conflict: terminated by other getUpdates request" });
    expect(await code(p)).toBe("stopped");
    expect(errors.map((e) => e.code)).toEqual(["conflict"]);
    expect(await code(door.request(clip()))).toBe("not_started");
  });
});

describe("eviction", () => {
  test("maxRecords drops the oldest finished; id can be reused", async () => {
    await make({ maxRecords: 1 }).start();
    await door.request(clip(), "a");
    await door.request(clip(), "b");
    bot.press(1, "a:a");
    await door.wait("a");
    bot.press(2, "a:b");
    await door.wait("b");
    expect(await code(door.check("a"))).toBe("unknown_id");
    expect((await door.check("b")).status).toBe("approved");
    await door.request(clip(), "a");
    expect((await door.check("a")).status).toBe("pending");
  });

  test("retainMs evicts finished records", async () => {
    await make({ retainMs: 50 }).start();
    await door.request(clip(), "x");
    bot.press(1, "d:x");
    await door.wait("x");
    await Bun.sleep(80);
    expect(await code(door.check("x"))).toBe("unknown_id");
  });
});

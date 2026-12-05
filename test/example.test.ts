import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { startMockBot, type MockBot } from "./mock-bot.js";

const CHAT = 42;
const PORT = 31000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
let bot: MockBot;
let proc: Subprocess;
let log = "";

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

beforeAll(async () => {
  bot = startMockBot({ chatId: CHAT });
  proc = Bun.spawn(["bun", "example/server.ts"], {
    env: { ...process.env, TG_TOKEN: bot.token, TG_CHAT_ID: String(CHAT), TG_API_BASE: bot.url, PORT: String(PORT) },
    stdout: "pipe",
    stderr: "inherit",
  });
  void (async () => {
    const dec = new TextDecoder();
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) log += dec.decode(r.value);
  })();
  const end = Date.now() + 5000;
  while (true) {
    try {
      if ((await fetch(BASE)).ok) break;
    } catch {}
    if (Date.now() > end) throw new Error("example server did not start");
    await Bun.sleep(50);
  }
});

afterAll(async () => {
  proc.kill("SIGTERM");
  await proc.exited;
  await bot.stop();
});

function knock(name: string, signal?: AbortSignal) {
  const form = new FormData();
  form.set("video", new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: "video/webm" }), "knock.webm");
  form.set("name", name);
  return fetch(`${BASE}/knock`, { method: "POST", body: form, ...(signal ? { signal } : {}) });
}

test("serves the page", async () => {
  const res = await fetch(BASE);
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(await res.text()).toContain("Ring the door");
});

test("knock is held open past Bun's 10s idle timeout, then approved", async () => {
  const before = bot.messages.size;
  const res = knock("Alice");
  await until(() => bot.messages.size === before + 1);
  const [msgId, msg] = [...bot.messages].at(-1)!;
  expect(msg.caption).toContain("name: Alice");
  await Bun.sleep(11_000);
  bot.press(msgId, msg.replyMarkup!.inline_keyboard[0]![0]!.callback_data, { from: { id: 7, username: "owner" } });
  const r = await res;
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ status: "approved", by: "owner" });
}, 20_000);

test("declined", async () => {
  const before = bot.messages.size;
  const res = knock("Bob");
  await until(() => bot.messages.size === before + 1);
  const [msgId, msg] = [...bot.messages].at(-1)!;
  bot.press(msgId, msg.replyMarkup!.inline_keyboard[0]![1]!.callback_data);
  expect(await (await res).json()).toMatchObject({ status: "declined" });
});

test("closing the tab stops the server waiting", async () => {
  const before = bot.messages.size;
  const ctrl = new AbortController();
  const res = knock("Carol", ctrl.signal).catch(() => null);
  await until(() => bot.messages.size === before + 1);
  ctrl.abort();
  await res;
  await until(() => /knock \S+: visitor left/.test(log));
});

test("missing video is a 400", async () => {
  const r = await fetch(`${BASE}/knock`, { method: "POST", body: new FormData() });
  expect(r.status).toBe(400);
});

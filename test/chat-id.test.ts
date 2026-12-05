import { afterEach, beforeEach, expect, test } from "bun:test";
import { startMockBot, type MockBot } from "./mock-bot.js";

let bot: MockBot;
beforeEach(() => {
  bot = startMockBot();
});
afterEach(async () => {
  await bot.stop();
});

function run(token: string) {
  return Bun.spawn(["bun", "scripts/chat-id.ts", token], {
    env: { ...process.env, TG_API_BASE: bot.url },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("prints the chat id of the first message", async () => {
  const proc = run(bot.token);
  await Bun.sleep(300); // let it reach getUpdates
  bot.sendMessage({ id: 123456789, type: "private", username: "owner" }, "hi");
  expect(await proc.exited).toBe(0);
  const out = await new Response(proc.stdout).text();
  expect(out).toContain("Send a message to @mock_bot");
  expect(out).toContain("chat id: 123456789   (private, @owner)");
  expect(out).toContain("TG_CHAT_ID=123456789");
});

test("group chats work too", async () => {
  const proc = run(bot.token);
  await Bun.sleep(300);
  bot.sendMessage({ id: -1001234567890, type: "supergroup", title: "Door" }, "hi");
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stdout).text()).toContain("TG_CHAT_ID=-1001234567890");
});

test("bad token exits 1 with a clear message", async () => {
  const proc = run("bad");
  expect(await proc.exited).toBe(1);
  expect(await new Response(proc.stderr).text()).toContain("401 Unauthorized");
});

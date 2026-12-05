/**
 * Prints the chat id to use as domofon's chatId.
 *
 *   TG_TOKEN=123:abc bun scripts/chat-id.ts      (or: bun scripts/chat-id.ts 123:abc)
 *
 * Then send your bot any message (or add it to a group). Stop any running domofon on the same
 * token first: only one poller per token, and it would swallow the message.
 */
import { TelegramApi, TelegramError } from "../src/telegram.js";

interface Chat {
  id: number;
  type: string;
  username?: string;
  title?: string;
  first_name?: string;
}
type Update = { update_id: number } & Partial<
  Record<"message" | "channel_post" | "my_chat_member", { chat: Chat }>
>;

const token = process.argv[2] ?? process.env.TG_TOKEN;
if (!token) {
  console.error("usage: TG_TOKEN=<bot token> bun scripts/chat-id.ts   (or pass the token as an argument)");
  process.exit(1);
}
const api = new TelegramApi(token, process.env.TG_API_BASE ?? "https://api.telegram.org");

try {
  const me = await api.call<{ username: string }>("getMe");
  const hook = await api.call<{ url: string }>("getWebhookInfo");
  if (hook.url) {
    console.error(`@${me.username} has a webhook set (${hook.url}); getUpdates won't work while it is.`);
    console.error("Remove it with deleteWebhook (domofon.start() does this too), then run again.");
    process.exit(1);
  }
  console.log(`Send a message to @${me.username} (https://t.me/${me.username}), or add it to a group…`);

  let offset = 0;
  while (true) {
    const updates = await api.call<Update[]>("getUpdates", {
      offset,
      timeout: 30,
      allowed_updates: ["message", "channel_post", "my_chat_member"],
    });
    for (const u of updates) {
      offset = u.update_id + 1;
      const chat = (u.message ?? u.channel_post ?? u.my_chat_member)?.chat;
      if (!chat) continue;
      const name = chat.title ?? (chat.username ? `@${chat.username}` : chat.first_name ?? "");
      console.log(`\nchat id: ${chat.id}   (${chat.type}${name ? `, ${name}` : ""})`);
      console.log(`\nTG_CHAT_ID=${chat.id}`);
      process.exit(0);
    }
  }
} catch (e) {
  if (e instanceof TelegramError && e.status === 401) console.error("The token was rejected (401 Unauthorized).");
  else if (e instanceof TelegramError && e.status === 409) console.error("Another poller or a webhook is using this token (409). Stop it and retry.");
  else console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}

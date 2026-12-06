/** A tiny in-process fake of the Telegram Bot API, enough for domofon's calls. */

export interface MockMessage {
  message_id: number;
  chatId: number;
  caption: string;
  replyMarkup: { inline_keyboard: { text: string; callback_data: string }[][] } | undefined;
  video: { name: string; type: string; size: number };
}

export interface MockError {
  status: number;
  description: string;
  retry_after?: number;
}

export interface MockBot {
  url: string;
  token: string;
  messages: Map<number, MockMessage>;
  answers: { callback_query_id: string; text?: string }[];
  calls: string[];
  /** The last setWebhook parameters, or undefined. */
  webhook: Record<string, unknown> | undefined;
  /** Queue errors for the next calls of a method. */
  fail(method: string, ...errors: MockError[]): void;
  /** Simulate a button press; returns the callback query id. */
  press(messageId: number, data: string, opts?: PressOptions): string;
  /** Build the update a press would produce, without queueing it (for webhook tests). */
  pressUpdate(messageId: number, data: string, opts?: PressOptions): { update_id: number } & Record<string, unknown>;
  /** Simulate a user writing to the bot. */
  sendMessage(chat: { id: number; type: string; username?: string; title?: string }, text: string): void;
  stop(): Promise<void>;
}

export interface PressOptions {
  chatId?: number;
  from?: { id: number; username?: string };
}

export function startMockBot({ token = "123:TEST", chatId = 42 } = {}): MockBot {
  const messages = new Map<number, MockMessage>();
  const answers: MockBot["answers"] = [];
  const calls: string[] = [];
  const failures = new Map<string, MockError[]>();
  let updates: ({ update_id: number } & Record<string, unknown>)[] = [];
  let nextUpdateId = 1;
  let nextMessageId = 1;
  let nextQueryId = 1;
  let wake: (() => void)[] = [];
  let webhook: Record<string, unknown> | undefined;

  const wakeAll = () => {
    const w = wake;
    wake = [];
    for (const f of w) f();
  };
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const err = (e: MockError) =>
    Response.json(
      {
        ok: false,
        error_code: e.status,
        description: e.description,
        ...(e.retry_after !== undefined ? { parameters: { retry_after: e.retry_after } } : {}),
      },
      { status: e.status },
    );

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url).pathname);
      if (!m) return new Response("not found", { status: 404 });
      const [, reqToken, method] = m as unknown as [string, string, string];
      calls.push(method);
      if (reqToken !== token) return err({ status: 401, description: "Unauthorized" });
      const queued = failures.get(method)?.shift();
      if (queued) return err(queued);

      const ctype = req.headers.get("content-type") ?? "";
      let body: Record<string, any> = {};
      if (ctype.startsWith("multipart/form-data")) {
        const form = await req.formData();
        for (const [k, v] of form) body[k] = v;
      } else if (ctype.includes("json")) {
        body = (await req.json()) as Record<string, any>;
      }

      switch (method) {
        case "getMe":
          return ok({ id: 1, is_bot: true, username: "mock_bot" });
        case "deleteWebhook":
          return ok(true);
        case "getWebhookInfo":
          return ok({ url: webhook?.url ?? "", pending_update_count: updates.length });
        case "setWebhook":
          webhook = body;
          return ok(true);
        case "deleteMessage":
          if (!messages.delete(Number(body.message_id))) {
            return err({ status: 400, description: "Bad Request: message to delete not found" });
          }
          return ok(true);
        case "sendVideo": {
          const video = body.video as File;
          const msg: MockMessage = {
            message_id: nextMessageId++,
            chatId: Number(body.chat_id),
            caption: String(body.caption ?? ""),
            replyMarkup: body.reply_markup ? JSON.parse(String(body.reply_markup)) : undefined,
            video: { name: video.name, type: video.type, size: video.size },
          };
          messages.set(msg.message_id, msg);
          return ok({ message_id: msg.message_id, chat: { id: msg.chatId } });
        }
        case "getUpdates": {
          const offset = Number(body.offset ?? 0);
          updates = updates.filter((u) => u.update_id >= offset);
          if (updates.length === 0 && Number(body.timeout ?? 0) > 0) {
            // Hold briefly (not the full timeout) so tests stay fast.
            await new Promise<void>((r) => {
              const t = setTimeout(r, 200);
              wake.push(() => (clearTimeout(t), r()));
            });
          }
          return ok(updates.slice(0, Number(body.limit ?? 100)));
        }
        case "answerCallbackQuery":
          answers.push({ callback_query_id: body.callback_query_id, text: body.text });
          return ok(true);
        case "editMessageCaption": {
          const msg = messages.get(Number(body.message_id));
          if (!msg) return err({ status: 400, description: "Bad Request: message to edit not found" });
          msg.caption = String(body.caption);
          msg.replyMarkup = body.reply_markup;
          return ok(true);
        }
        default:
          return err({ status: 404, description: `Not Found: method ${method}` });
      }
    },
  });

  const pressUpdate = (messageId: number, data: string, opts: PressOptions = {}) => {
    const msg = messages.get(messageId);
    return {
      update_id: nextUpdateId++,
      callback_query: {
        id: String(nextQueryId++),
        from: { id: 7, first_name: "Owner", ...opts.from },
        message: { message_id: messageId, chat: { id: opts.chatId ?? chatId }, caption: msg?.caption },
        data,
      },
    };
  };

  return {
    url: `http://localhost:${server.port}`,
    token,
    messages,
    answers,
    calls,
    get webhook() {
      return webhook;
    },
    fail(method, ...errors) {
      failures.set(method, [...(failures.get(method) ?? []), ...errors]);
    },
    pressUpdate,
    press(messageId, data, opts = {}) {
      const update = pressUpdate(messageId, data, opts);
      updates.push(update);
      wakeAll();
      return update.callback_query.id;
    },
    sendMessage(chat, text) {
      updates.push({
        update_id: nextUpdateId++,
        message: { message_id: nextMessageId++, chat, from: { id: chat.id }, text },
      });
      wakeAll();
    },
    async stop() {
      await server.stop(true);
    },
  };
}

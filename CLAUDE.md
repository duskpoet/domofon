# domofon

npm library: a visitor's video clip goes to a Telegram chat with Approve / Decline buttons, and the
host app awaits the decision. The user-facing docs are in README.md; this file covers what you need
in order to change the code.

## Commands

```sh
bun test            # all tests, against the mock Bot API (~13s; one test deliberately waits 11s)
bun run typecheck
bun run build       # tsc -> dist/ (ESM + .d.ts, no source maps)
bun run example     # TG_TOKEN, TG_CHAT_ID required; PORT optional (default 3000)
bun run chat-id     # TG_TOKEN required: prints the chat id of the next message to the bot
```

Publishing to npm is done by the maintainer, not by agents. `prepublishOnly` runs the typecheck, tests and build.

## Layout

- `src/domofon.ts`: request/check/wait/sweep, poll loop, webhook handling, callbacks, expiry, waiters.
- `src/store.ts`: the `DomofonStore` interface, `StoredRecord` (plain JSON, epoch ms) and the default `MemoryStore` (eviction).
- `src/telegram.ts`: a thin `fetch` client; throws `TelegramError` (status, description, retryAfter).
- `src/caption.ts`: default caption, HTML escaping, truncation.
- `src/errors.ts`: `DomofonError` and its `code` union.
- `scripts/chat-id.ts`: dev helper, not shipped in the package.
- `example/`: `Bun.serve` app plus a MediaRecorder page (records a fixed 5s clip and sends it automatically).
- `example/cloudflare/`: Worker + one Durable Object (store on DO storage, webhook, alarm runs `sweep()`). It is only
  typechecked here, with hand-written minimal Workers types; nothing runs it in tests.
- `test/mock-bot.ts`: fake Bot API; `press()` and `sendMessage()` inject updates, `pressUpdate()` builds one for
  `handleUpdate`, and `fail()` queues errors.

## Constraints

- **No runtime dependencies.** Use web standards only, and keep Node ≥ 18 and Cloudflare Workers working.
  That rules out `AbortSignal.any` and the global `File` constructor (both are Node 20+). `node:crypto` is
  only reached through a non-literal dynamic import when global Web Crypto is missing (Node 18).
- Use relative imports with `.js` extensions (`moduleResolution: NodeNext`); Bun maps them to the `.ts` files.
- `apiBase` is an undocumented option used only for tests. The example server and `chat-id` read it from `TG_API_BASE`.

## Behaviour that is decided (don't change it without asking)

- **Two modes.** `polling` (default): updates arrive by long polling (`getUpdates`), one poller per token, and
  `start()` calls `getMe`, then `deleteWebhook`. `webhook`: `handleWebhook`/`handleUpdate` process updates;
  `start()` only calls `getMe` and is optional; nothing ever calls `getUpdates` or `deleteWebhook`.
  Webhook mode requires `webhookSecret`, and `handleWebhook` rejects calls without it (forged updates could approve).
- **Pluggable store, memory by default.** `DomofonStore` is get / create (false if taken) / decide (compare-and-set
  from pending, matching `messageId`) / listPending. The library ships only `MemoryStore`; persistence is the user's store.
- **Waiters are per instance.** `wait()` resolves only for decisions this instance records. In webhook mode waiters
  resolve after the Telegram side effects finish. `onDecision` is the hook for crossing instances.
- **The first press wins and is final.** Later presses get "Already decided".
- **A press must match both the id and the stored `message_id`.** Evicted ids can be reused, and an old message's
  button must never decide a new request.
- **Callbacks from any chat other than `chatId` are ignored completely.** They get no answer and no edit.
  There is no approver allow-list.
- **Eviction is the store's job.** `MemoryStore` prunes lazily on each of its calls, with no background timer. It removes
  finished records older than `retainMs` and the oldest beyond `maxRecords`. Pending records are never evicted.
- **Expiry needs `ttlMs`.** Polling mode: each request gets its own timer (clamped to the setTimeout maximum, then re-armed);
  `stop()` clears the timers and `start()` re-arms them from `listPending()`. Webhook mode: no per-record timers; a
  pending `wait()` arms its own. In both modes `check`/`wait`/presses expire a request on the spot if its time has passed,
  and `sweep()` expires every due request (for cron/alarms).
- **`stop()` rejects waiters with `stopped` but keeps records.** It then confirms the offset with a final `getUpdates`.
- **Poll errors:** 401 and 409 are fatal (teardown, then `onError`). Everything else is retried with backoff
  (1s to 30s, with jitter) or `retry_after`.
- **Telegram side effects never throw.** `answerCallbackQuery` and `editMessageCaption` failures are logged and dropped.
- **Captions:** the `caption` callback returns plain text, which the library escapes. The body is cut to 924 chars so the
  bold status line still fits in Telegram's 1024-char limit.
- **`request()` reserves the id during upload,** so a concurrent duplicate in the same instance is refused. The record is
  created after the upload; if `create` loses a race with another instance, the uploaded message is deleted and
  `duplicate_id` is thrown. If the upload fails, nothing is stored.
- **Out of scope by decision:** a browser recording helper in the library, issuing sessions or tokens, more than one
  approval chat, persistent store implementations in the library, and replay protection (the human approving judges each clip).

## When changing things

- A new error code means updating the union in `errors.ts` and the error table in README.md.
- A new option or API change means updating README.md, which is the only user-facing documentation.
- New Bot API methods need a case in `test/mock-bot.ts`.
- Tests that wait for side effects poll with `until()`. Attach a handler to an expected rejection before
  triggering it (wrap it in `code(...)`), or Bun reports the rejection as unhandled.

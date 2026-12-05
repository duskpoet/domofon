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

- `src/domofon.ts`: everything stateful (store, request/check/wait, poll loop, callbacks, expiry, eviction).
- `src/telegram.ts`: a thin `fetch` client; throws `TelegramError` (status, description, retryAfter).
- `src/caption.ts`: default caption, HTML escaping, truncation.
- `src/errors.ts`: `DomofonError` and its `code` union.
- `scripts/chat-id.ts`: dev helper, not shipped in the package.
- `example/`: `Bun.serve` app plus a MediaRecorder page (records a fixed 5s clip and sends it automatically).
- `test/mock-bot.ts`: fake Bot API; `press()` and `sendMessage()` inject updates, and `fail()` queues errors.

## Constraints

- **No runtime dependencies.** Use web standards plus `node:crypto` only, and keep Node ≥ 18 working.
  That rules out `AbortSignal.any` and the global `File` constructor (both are Node 20+).
- Use relative imports with `.js` extensions (`moduleResolution: NodeNext`); Bun maps them to the `.ts` files.
- `apiBase` is an undocumented option used only for tests. The example server and `chat-id` read it from `TG_API_BASE`.

## Behaviour that is decided (don't change it without asking)

- **Single process.** Updates arrive by long polling (`getUpdates`), with one poller per token. `start()` calls `getMe`, then `deleteWebhook`.
- **In-memory store only.** There is no persistence; a restart loses pending requests.
- **The first press wins and is final.** Later presses get "Already decided".
- **A press must match both the id and the stored `message_id`.** Evicted ids can be reused, and an old message's
  button must never decide a new request.
- **Callbacks from any chat other than `chatId` are ignored completely.** They get no answer and no edit.
  There is no approver allow-list.
- **Eviction is lazy.** `#sweep()` runs on each library call, with no background timer. It removes finished records
  older than `retainMs` and the oldest beyond `maxRecords`. Pending records are never evicted.
- **Expiry needs `ttlMs`.** Each request gets its own timer (clamped to the setTimeout maximum, then re-armed).
  `stop()` clears the timers and `start()` re-arms them. `check`/`wait` also expire a request on the spot if its time has passed.
- **`stop()` rejects waiters with `stopped` but keeps records.** It then confirms the offset with a final `getUpdates`.
- **Poll errors:** 401 and 409 are fatal (teardown, then `onError`). Everything else is retried with backoff
  (1s to 30s, with jitter) or `retry_after`.
- **Telegram side effects never throw.** `answerCallbackQuery` and `editMessageCaption` failures are logged and dropped.
- **Captions:** the `caption` callback returns plain text, which the library escapes. The body is cut to 924 chars so the
  bold status line still fits in Telegram's 1024-char limit.
- **`request()` reserves the id during upload,** so a concurrent duplicate is refused. If the upload fails, nothing is stored.
- **Out of scope by decision:** a browser recording helper in the library, issuing sessions or tokens, more than one
  approval chat, persistence, and replay protection (the human approving judges each clip).

## When changing things

- A new error code means updating the union in `errors.ts` and the error table in README.md.
- A new option or API change means updating README.md, which is the only user-facing documentation.
- New Bot API methods need a case in `test/mock-bot.ts`.
- Tests that wait for side effects poll with `until()`. Attach a handler to an expected rejection before
  triggering it (wrap it in `code(...)`), or Bun reports the rejection as unhandled.

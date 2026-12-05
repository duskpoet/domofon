# domofon: video-clip approval auth

> Draft v1. Items marked ✅ were decided in the Q&A.

## Concept

1. Someone wants access. The client records a short clip and sends it to the app's backend.
2. The backend calls `domofon.request(video, id?)`. The library uploads the clip to a fixed Telegram chat
   with **Approve / Decline** inline buttons.
3. The owner presses a button in Telegram.
4. The library gets the button press (callback query), records the decision, edits the Telegram message
   to show the result, and resolves anyone waiting on that id.
5. The backend calls `check(id)` (poll) or `wait(id)` (blocking) and grants or denies access.

The library only decides **approved / declined**. Sessions, tokens and cookies are up to the host app.

## Public API (draft)

```ts
import { createDomofon } from "domofon";

const door = createDomofon({
  token: process.env.TG_TOKEN!,   // bot token
  chatId: -100123456789,          // chat where clips go
  // optional
  ttlMs?: number,                 // pending requests expire after this; default: never ✅
  onError?: (err: DomofonError) => void, // fatal poll errors (401, 409) ✅
  logger?: Pick<Console, "debug" | "info" | "warn" | "error">, // default: console ✅
  retainMs?: number,              // keep finished records this long; default 1h ✅
  maxRecords?: number,            // cap on finished records; default 1000 ✅
  caption?: (req: { id; meta; createdAt }) => string, // ✅ default: id, time, then meta as "key: value" lines
                                  // returns plain text; the library HTML-escapes it and cuts it to 924 chars,
                                  // leaving room for the status line within Telegram's 1024-char limit
});

// async: resolves once Telegram has accepted the clip; throws DomofonError when the upload fails ✅ decided
// a request whose upload failed is not stored
const { id, status, createdAt, expiresAt } = await door.request(video, id?, meta?); // returns the full Decision
//  video: Blob | File | Uint8Array ✅. Sent as-is with sendVideo, with no transcoding.
//  The filename extension comes from the MIME type (webm/mp4). Telegram may show webm as a file instead of playing it inline.
//  Anything over 50 MB throws DomofonError("too_large") before upload.

await door.check(id);             // -> Decision (does not block)
await door.wait(id, { timeoutMs, signal }); // ✅ resolves on approved/declined/expired
//   throws DomofonError("timeout") on timeout; on abort, rethrows signal.reason
//   check and wait both throw DomofonError("unknown_id") when the id isn't in memory ✅

await door.start();               // ✅ explicit: calls getMe (validates the token), then deleteWebhook, then starts the poll loop
await door.stop();                // ✅ stops the loop: aborts the in-flight getUpdates and acks the last offset
//   request() before start() (or after stop()) throws DomofonError("not_started") ✅
//   stop() rejects every pending wait() with DomofonError("stopped"); the records stay, so check() still works ✅
```

```ts
type Status = "pending" | "approved" | "declined" | "expired";
type Decision = {
  id: string;
  status: Status;
  decidedBy?: { userId: number; username?: string };
  decidedAt?: Date;
  createdAt: Date;
  expiresAt?: Date;
  meta?: Record<string, unknown>;
};
```

## Internals

- **Telegram transport:** plain `fetch` against the Bot API, no dependencies.
  - `sendVideo` (multipart) with `reply_markup.inline_keyboard` and `callback_data = "a:<id>" | "d:<id>"`.
  - Updates arrive by **long polling** (`getUpdates`), handled by the library inside a single process. ✅ decided
    - At startup it calls `deleteWebhook`, because polling fails while a webhook is set.
    - Only one instance can poll a given bot token at a time. This is documented as a hard constraint.
  - On callback: check the chat, save the decision, `answerCallbackQuery`, `editMessageCaption` (e.g. "✅ Approved by @x") and remove the buttons.
- **Store:** an in-memory `Map<id, Record>` with no persistence. ✅ decided
  - A restart loses every pending request. Pressing a button whose id is unknown answers "request no longer exists", edits the message and removes the buttons.
  - Eviction ✅: finished records (approved/declined/expired) are removed `retainMs` after they finish (default 1h). When finished records exceed `maxRecords` (default 1000), the oldest go first. Pending records are never evicted. Once a record is evicted, `check` throws `unknown_id` and its id can be used again.
    - Eviction runs on each library call (request/check/wait/callback); there is no background timer.
  - A press counts only if both the id and the message id match the stored record. Since evicted ids can be reused, an old message's button must not decide a new request.
- **Waiters:** an in-process `Map<id, Set<resolver>>`, which is enough for a single process.
- **Ids:** `crypto.randomUUID()` (36 chars) when no id is given. ✅ decided
  - A caller-supplied id must match `^[A-Za-z0-9_-]{1,48}$`, or `request` throws `DomofonError("invalid_id")`.
  - Button data is `"a:<id>"` / `"d:<id>"`, at most 50 bytes, which fits Telegram's 64-byte limit.
  - Reusing an id that is still in memory, whatever its status, throws `DomofonError("duplicate_id")`.
- **Expiry:** only when `ttlMs` is set. A per-request timer marks the request `expired`, edits the message to "⌛ Expired" and removes the buttons. Pressing a button after expiry changes nothing.
  - Timers pause on `stop()` and re-arm on `start()`. `check`/`wait` also expire a request on the spot if its time has passed.
- **Finality:** ✅ decided. The first press wins and the decision is permanent. The buttons are removed, and any later stale press (e.g. a double tap) is answered with "already decided".

- **Poll loop errors** ✅: network errors, 5xx and 429 are retried forever with exponential backoff (1s→30s, jitter), honouring `parameters.retry_after` on 429. **401** (bad token) and **409** (another poller or a webhook on the same token) are fatal: the loop stops (same as `stop()`) and `onError` is called.
- **Telegram API errors inside `request`** are thrown as `DomofonError("telegram", { status, description })`.

## Errors

`class DomofonError extends Error { code: "invalid_id" | "duplicate_id" | "too_large" | "not_started" | "stopped" | "unknown_id" | "timeout" | "telegram" | "unauthorized" | "conflict" }`

## Packaging ✅

- Published to npm as ESM with `.d.ts`, built with `tsc` or `bun build` plus `tsc --emitDeclarationOnly`.
- Runs on Bun and on Node ≥ 18. Only web standards are used (`fetch`, `FormData`, `Blob`, `AbortController`), with no runtime dependencies.
- Developed with Bun: `bun test`, plus a mock Bot API built on `Bun.serve`. A hidden config option `apiBase` points the library at the mock.
- The npm name `domofon` was free (checked 2026-12-05). `prepublishOnly` runs typecheck, tests and build.

## Security notes

- There is no built-in challenge or replay protection. The human approver judges each clip. ✅ decided (accepted risk: an old clip can be re-sent)
- `chatId` is a private chat with the bot, so there is no approver allow-list. ✅ decided
- Callbacks whose `message.chat.id !== chatId` are ignored (not even answered). This matters if the bot gets added somewhere else.
- Size limit of 50 MB, which is Telegram's upload cap for bots. Duration is not checked; the example app records 5s clips.

## Out of scope (for now?)

- A reusable browser recording helper. The example app has its own inline recorder. ✅ decided
- Issuing sessions or tokens
- More than one approval chat

## Milestones

1. Core: config, in-memory store, `request`, `check`, `wait`, long polling
2. Message editing, expiry
3. Example app in `example/`: a `Bun.serve` page that records with MediaRecorder and sends one long-held `POST /knock` (multipart video). The server calls `request` and then `wait`, and replies with the decision. ✅ decided
   - `Bun.serve` closes idle connections after 10s by default, so the handler calls `server.timeout(req, 0)` to disable that for this route.
   - The browser's `AbortSignal` is passed to `wait`, so the server stops waiting if the user closes the tab.
4. Tests against a mock Bot API built on `Bun.serve`: request→press→wait resolves, duplicate/invalid ids, expiry, stale presses, a foreign chat, retries on 429/5xx, 409 fatal, stop rejecting waiters
5. npm build and publish

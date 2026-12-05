# domofon

Let people in by video. A visitor records a short clip and your backend sends it to your Telegram chat with **Approve / Decline** buttons. You tap one, and the waiting request resolves.

```ts
import { createDomofon } from "domofon";

const door = createDomofon({ token: process.env.TG_TOKEN!, chatId: 123456789 });
await door.start();

const { id } = await door.request(videoBlob, undefined, { name: "Alice" });
const decision = await door.wait(id, { timeoutMs: 5 * 60_000 });
if (decision.status === "approved") {
  // let them in: issue a session, open the door, …
}
```

domofon only decides **approved / declined / expired**. Sessions, tokens and cookies stay with your app.

- No runtime dependencies. It uses only `fetch`, `FormData`, `Blob` and `AbortController`.
- Runs on Bun and Node ≥ 18. Ships as ESM with type definitions.
- Gets button presses by long polling, so there is no webhook and no public URL to set up.

## Setup

1. **Create a bot.** Message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token.
2. **Find your chat id.** Open a chat with your bot and press **Start**. Then, from a clone of this repo:

   ```sh
   TG_TOKEN=<token> bun run chat-id
   ```

   Send the bot any message, and the script prints `TG_CHAT_ID=…`. For a private chat this is your own user id.
   Without the script, you can call `https://api.telegram.org/bot<token>/getUpdates` and read `message.chat.id`.
3. `npm install domofon` (or `bun add domofon`).

## How it works

1. `request(video)` uploads the clip to `chatId` with two inline buttons.
2. You press one. domofon receives the callback, records who decided, edits the caption (for example "✅ Approved by @you") and removes the buttons.
3. Everyone waiting in `wait(id)` gets the decision. `check(id)` returns it without blocking.

The first press wins and can't be changed. Later presses are answered with "Already decided".

## API

### `createDomofon(options)`

| option       | default   | meaning                                                                                           |
| ------------ | --------- | ------------------------------------------------------------------------------------------------- |
| `token`      | required  | Bot token                                                                                         |
| `chatId`     | required  | Chat the clips are sent to                                                                        |
| `ttlMs`      | never     | Pending requests expire after this long; the message changes to "⌛ Expired"                      |
| `retainMs`   | 1 hour    | How long finished records are kept for `check()`                                                  |
| `maxRecords` | 1000      | Most finished records kept; the oldest go first. Pending records are never dropped                |
| `caption`    | see below | `({ id, meta, createdAt }) => string`, plain text; domofon escapes it and cuts it to fit Telegram |
| `onError`    | none      | Called when polling stops for good (`unauthorized` or `conflict`)                                 |
| `logger`     | `console` | Any object with `debug`, `info`, `warn` and `error`                                               |

The default caption shows the id, the time (UTC) and each `meta` entry as a `key: value` line.

### `await door.start()` / `await door.stop()`

`start()` checks the token (`getMe`), removes any webhook (polling can't work while one is set) and starts polling.
`stop()` ends polling, rejects every pending `wait()` with `stopped`, and confirms the updates already processed, so a restart doesn't see them again. Records are kept, so `check()` still works after `stop()`.

### `await door.request(video, id?, meta?) → Decision`

- `video`: a `Blob`, `File` or `Uint8Array`. It is sent as-is, without transcoding, and can be at most 50 MB.
  mp4 plays inline in Telegram, while webm may show up as a file. For a `Uint8Array`, the type is detected from the bytes.
- `id`: optional, matching `^[A-Za-z0-9_-]{1,48}$`. Without one, a UUID is generated.
- `meta`: optional object. It's shown in the default caption and returned with every `Decision`.

The promise resolves once Telegram has accepted the upload. If the upload fails it throws, and nothing is stored.

### `await door.check(id) → Decision`

### `await door.wait(id, { timeoutMs?, signal? }) → Decision`

Resolves when the request is approved, declined or expired.
It throws `timeout` when `timeoutMs` runs out. On abort, it rethrows `signal.reason`.
Pass the HTTP request's signal, so the wait ends when the visitor leaves.

```ts
type Decision = {
  id: string;
  status: "pending" | "approved" | "declined" | "expired";
  decidedBy?: { userId: number; username?: string };
  decidedAt?: Date;
  createdAt: Date;
  expiresAt?: Date;
  meta?: Record<string, unknown>;
};
```

### Errors

Every error is a `DomofonError` with a `code`:

| code           | when                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------- |
| `invalid_id`   | `id` doesn't match the pattern                                                                |
| `duplicate_id` | `id` is still in memory (pending, or finished but not yet dropped)                            |
| `too_large`    | the video is over 50 MB                                                                       |
| `not_started`  | `request()` before `start()` or after `stop()`                                                |
| `stopped`      | `stop()` was called (or polling failed for good) while waiting                                |
| `unknown_id`   | the id was never used, or its record has been dropped                                         |
| `timeout`      | `wait()` ran out of time                                                                      |
| `telegram`     | the Bot API rejected a call; see `status` and `description`                                   |
| `unauthorized` | the token was rejected (401)                                                                  |
| `conflict`     | another process is polling with this token, or a webhook is set (409)                         |

While polling, network errors, 5xx and 429 responses are retried with backoff (1s up to 30s), and `retry_after` is honoured.
A 401 or 409 stops polling and calls `onError`.

## Limits and trade-offs

- **One process per bot token.** Telegram allows only one poller per token. Run a single instance, or give each instance its own bot.
- **Kept in memory only.** A restart loses pending requests. Pressing an old button then answers "Request no longer exists" and removes the buttons.
- **No replay protection.** The person approving judges each clip, so an old recording could be sent again. Show something in the caption (time, IP, name) that makes that easy to spot.
- **Only `chatId` counts.** Presses from any other chat are ignored, so adding the bot to a group gives nobody there the power to approve. Inside `chatId`, though, anyone who can see the message can press the buttons.

## Example app

`example/` holds a complete door: a page records a 5-second clip with MediaRecorder and POSTs it to a `Bun.serve` server, which calls `request` and then `wait`, and replies with the decision.

```sh
git clone https://github.com/duskpoet/domofon && cd domofon && bun install
TG_TOKEN=<token> TG_CHAT_ID=<chat id> bun run example   # http://localhost:3000
```

Browsers allow camera access only over https or on `localhost`.

If you run something similar on Bun, note that `Bun.serve` closes idle connections after 10 seconds. The example turns that off for the waiting route with `server.timeout(req, 0)`.

## Development

```sh
bun install
bun test           # runs against a mock Bot API built on Bun.serve
bun run typecheck
bun run build      # writes dist/
```

## License

MIT

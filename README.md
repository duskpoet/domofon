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
- Runs on Bun, Node ≥ 18 and Cloudflare Workers. Ships as ESM with type definitions.
- Gets button presses by long polling by default, so there is no webhook and no public URL to set up.
  For serverless runtimes there is a [webhook mode](#serverless-webhook-mode) with pluggable storage.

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

| option          | default       | meaning                                                                                           |
| --------------- | ------------- | ------------------------------------------------------------------------------------------------- |
| `token`         | required      | Bot token                                                                                         |
| `chatId`        | required      | Chat the clips are sent to                                                                        |
| `ttlMs`         | never         | Pending requests expire after this long; the message changes to "⌛ Expired"                      |
| `mode`          | `"polling"`   | `"webhook"` for serverless runtimes; see [webhook mode](#serverless-webhook-mode)                 |
| `webhookSecret` | none          | Required in webhook mode: 1–256 characters from `A-Z a-z 0-9 _ -`                                 |
| `store`         | `MemoryStore` | Where requests are kept; see [stores](#stores)                                                    |
| `retainMs`      | 1 hour        | Default store only: how long finished records are kept for `check()`                              |
| `maxRecords`    | 1000          | Default store only: most finished records kept; the oldest go first. Pending ones are never dropped |
| `caption`       | see below     | `({ id, meta, createdAt }) => string`, plain text; domofon escapes it and cuts it to fit Telegram |
| `onDecision`    | none          | Called with each `Decision` this instance records (approved, declined or expired)                 |
| `onError`       | none          | Called when polling stops for good (`unauthorized` or `conflict`)                                 |
| `logger`        | `console`     | Any object with `debug`, `info`, `warn` and `error`                                               |

The default caption shows the id, the time (UTC) and each `meta` entry as a `key: value` line.

### `await door.start()` / `await door.stop()`

`start()` checks the token (`getMe`), removes any webhook (polling can't work while one is set) and starts polling.
`stop()` ends polling, rejects every pending `wait()` with `stopped`, and confirms the updates already processed, so a restart doesn't see them again. Records are kept, so `check()` still works after `stop()`.

In webhook mode, `start()` only checks the token and is optional; it never polls or removes the webhook.
`stop()` rejects every pending `wait()` with `stopped`.

### `await door.request(video, id?, meta?) → Decision`

- `video`: a `Blob`, `File` or `Uint8Array`. It is sent as-is, without transcoding, and can be at most 50 MB.
  mp4 plays inline in Telegram, while webm may show up as a file. For a `Uint8Array`, the type is detected from the bytes.
- `id`: optional, matching `^[A-Za-z0-9_-]{1,48}$`. Without one, a UUID is generated.
- `meta`: optional object. It's shown in the default caption and returned with every `Decision`.
  With a store that serialises records, it must survive `JSON.stringify`.

The promise resolves once Telegram has accepted the upload. If the upload fails it throws, and nothing is stored.

### `await door.check(id) → Decision`

### `await door.wait(id, { timeoutMs?, signal? }) → Decision`

Resolves when the request is approved, declined or expired.
It throws `timeout` when `timeoutMs` runs out. On abort, it rethrows `signal.reason`.
Pass the HTTP request's signal, so the wait ends when the visitor leaves.

`wait()` only hears about decisions made by the same `Domofon` instance. See [webhook mode](#serverless-webhook-mode) for waiting across invocations.

### `await door.sweep() → Decision[]`

Expires every pending request whose `ttlMs` has run out and edits its caption to "⌛ Expired". It resolves with the requests it expired, once the captions are edited.
In polling mode each request has its own timer, so you don't need it. In webhook mode there are no timers (`check()`, `wait()` and button presses still expire a request on the spot), so run `sweep()` from a cron trigger or an alarm if expired clips should be marked in the chat even when nobody asks about them.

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
| `duplicate_id` | `id` is still in the store (pending, or finished but not yet dropped)                         |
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

Misconfiguration (webhook mode without a valid `webhookSecret`, `setWebhook()` in polling mode) throws a `TypeError`.

## Serverless (webhook mode)

Polling needs one long-lived process. On Cloudflare Workers, Vercel or Deno Deploy, use webhook mode: Telegram POSTs each button press to your endpoint, and requests live in a [store](#stores) that every invocation can reach.

```ts
const door = createDomofon({
  token: env.TG_TOKEN,
  chatId: 123456789,
  mode: "webhook",
  webhookSecret: env.TG_WEBHOOK_SECRET,
  store: myStore,
  ttlMs: 5 * 60_000,
});

// once, e.g. from a setup route or script:
await door.setWebhook("https://door.example.com/telegram");

// the webhook route:
if (url.pathname === "/telegram") return door.handleWebhook(request);
```

- `setWebhook(url, { dropPendingUpdates? })` registers the webhook for callback queries only, with `webhookSecret` as its secret token.
- `handleWebhook(request) → Response` checks the `X-Telegram-Bot-Api-Secret-Token` header (401 if it's wrong), parses the update and handles it. It replies 500 if the store fails, so Telegram delivers the update again.
- `verifyWebhook(request) → boolean` and `handleUpdate(update)` are the two halves, if you parse the request yourself. Never pass `handleUpdate` an update you haven't verified: anyone who can reach the endpoint could otherwise approve a request.
- `handleUpdate` resolves once the decision is stored, the button press answered and the caption edited, so the invocation can end right after it.

**Waiting across invocations.** `wait()` resolves only for decisions made by the same instance. If `request()`, `wait()` and the webhook all run in one place (a single Durable Object, as in the example below), nothing changes. If they don't:

- have the visitor's page poll an endpoint that calls `check(id)`, or
- use `onDecision` in the instance that handles the webhook to notify the waiting side (a Durable Object, a WebSocket, a queue…).

**Expiry.** There are no timers in webhook mode. A request past its `expiresAt` counts as expired as soon as `check()`, `wait()` or a button press looks at it; `wait()` also checks when the time runs out. Run [`sweep()`](#await-doorsweep--decision) on a schedule to mark the rest.

`example/cloudflare/` is a complete Worker: one Durable Object holds the store in its storage, serves `/knock` and the `/telegram` webhook, and runs `sweep()` from its alarm. It reuses the page from the Bun example.

```sh
cd example/cloudflare
# set TG_CHAT_ID in wrangler.toml, then:
npx wrangler secret put TG_TOKEN
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler deploy
curl -X POST -H "Authorization: Bearer <TG_WEBHOOK_SECRET>" https://<your worker>/setup
```

A bot has either a webhook or a poller. Starting polling mode with the same token removes the webhook.

## Stores

A store keeps the requests. The default `MemoryStore` keeps them in the process; it evicts finished records lazily, using `retainMs` and `maxRecords`.
Anything else implements `DomofonStore`:

```ts
interface DomofonStore {
  get(id: string): Promise<StoredRecord | undefined>;
  /** Returns false, changing nothing, if the id is taken. */
  create(rec: StoredRecord): Promise<boolean>;
  /** Only if the record is "pending" and has this messageId; returns the updated record, or undefined. */
  decide(id: string, messageId: number, outcome: Outcome): Promise<StoredRecord | undefined>;
  listPending(): Promise<StoredRecord[]>;
}

type StoredRecord = {
  id: string;
  status: "pending" | "approved" | "declined" | "expired";
  messageId: number; // the Telegram message with the clip
  caption: string; // plain text, reused when the status line is added
  createdAt: number; // epoch ms, like expiresAt and decidedAt
  expiresAt?: number;
  decidedAt?: number;
  decidedBy?: { userId: number; username?: string };
  meta?: Record<string, unknown>;
};

type Outcome = Pick<StoredRecord, "decidedBy" | "decidedAt"> & { status: "approved" | "declined" | "expired" };
```

Records are plain JSON. `create` and `decide` must be atomic (a transaction or a conditional write), because that is what keeps ids unique and makes the first press win when two webhook calls race.
Removing old finished records is up to the store. Pending ones should stay until they are decided or expire.

## Limits and trade-offs

- **One process per bot token** in polling mode. Telegram allows only one poller per token. Run a single instance, give each instance its own bot, or use webhook mode with a shared store.
- **Kept in memory only** with the default store. A restart loses pending requests. Pressing an old button then answers "Request no longer exists" and removes the buttons.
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

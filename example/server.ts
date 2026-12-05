/**
 * domofon example: a page records a short clip and POSTs it to /knock; the server sends it to
 * Telegram, holds the request open until the owner presses Approve / Decline, and replies.
 *
 *   TG_TOKEN=123:abc TG_CHAT_ID=123456789 bun example/server.ts
 *
 * Open http://localhost:3000 (PORT to change). The camera needs a secure context, and localhost counts.
 */
import { createDomofon, DomofonError } from "../src/index.js";

const token = process.env.TG_TOKEN;
const chatId = Number(process.env.TG_CHAT_ID);
if (!token || !Number.isFinite(chatId)) {
  console.error("Set TG_TOKEN and TG_CHAT_ID");
  process.exit(1);
}

const door = createDomofon({
  token,
  chatId,
  ttlMs: 5 * 60_000,
  apiBase: process.env.TG_API_BASE, // tests point this at the mock Bot API
  onError(err) {
    console.error(`domofon stopped (${err.code}): ${err.message}`);
    process.exit(1);
  },
});
await door.start();

const page = Bun.file(new URL("./index.html", import.meta.url).pathname);

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  routes: {
    "/": () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }),
    "/knock": {
      async POST(req, server) {
        // Bun closes connections idle for 10s; this one waits for a human.
        server.timeout(req, 0);

        let form: FormData;
        try {
          form = await req.formData();
        } catch {
          return Response.json({ error: "expected multipart/form-data" }, { status: 400 });
        }
        const video = form.get("video");
        if (!(video instanceof Blob) || video.size === 0) {
          return Response.json({ error: "missing video" }, { status: 400 });
        }
        const meta = {
          name: String(form.get("name") ?? "").slice(0, 100) || "(no name)",
          ip: server.requestIP(req)?.address ?? "?",
          ua: (req.headers.get("user-agent") ?? "?").slice(0, 200),
        };

        let id: string;
        try {
          ({ id } = await door.request(video, undefined, meta));
        } catch (e) {
          if (e instanceof DomofonError && e.code === "too_large") {
            return Response.json({ error: "clip too large" }, { status: 413 });
          }
          console.error("request failed", e);
          return Response.json({ error: "could not reach Telegram" }, { status: 502 });
        }
        console.log(`knock ${id} from ${meta.name} (${meta.ip}), ${video.size} bytes`);

        try {
          // req.signal aborts when the visitor closes the tab, so we stop waiting.
          const d = await door.wait(id, { signal: req.signal });
          console.log(`knock ${id}: ${d.status}`);
          return Response.json({ id, status: d.status, by: d.decidedBy?.username ?? null });
        } catch (e) {
          if (req.signal.aborted) {
            console.log(`knock ${id}: visitor left`);
            return new Response(null, { status: 499 });
          }
          console.error(`knock ${id}: wait failed`, e);
          return Response.json({ error: "server is shutting down" }, { status: 503 });
        }
      },
    },
  },
  fetch: () => new Response("not found", { status: 404 }),
});

console.log(`domofon example on http://localhost:${server.port}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await door.stop();
    await server.stop();
    process.exit(0);
  });
}

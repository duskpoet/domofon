/** Telegram's caption limit (characters after entity parsing). */
export const CAPTION_LIMIT = 1024;
/** The request caption is cut to this, leaving room for the status line added on edit. */
export const CAPTION_BODY_LIMIT = CAPTION_LIMIT - 100;

export interface CaptionInput {
  id: string;
  meta?: Record<string, unknown>;
  createdAt: Date;
}

/** Default caption: id, time, then meta as "key: value" lines. Plain text; escaped by the caller. */
export function defaultCaption({ id, meta, createdAt }: CaptionInput): string {
  const lines = [`Request ${id}`, `${createdAt.toISOString().slice(0, 19).replace("T", " ")} UTC`];
  for (const [key, value] of Object.entries(meta ?? {})) {
    lines.push(`${key}: ${formatValue(value)}`);
  }
  return lines.join("\n");
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = max - 1;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return s.slice(0, cut) + "…";
}

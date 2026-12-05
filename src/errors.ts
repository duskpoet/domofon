export type DomofonErrorCode =
  | "invalid_id"
  | "duplicate_id"
  | "too_large"
  | "not_started"
  | "stopped"
  | "unknown_id"
  | "timeout"
  | "telegram"
  | "unauthorized"
  | "conflict";

export class DomofonError extends Error {
  readonly code: DomofonErrorCode;
  /** Telegram error_code (or HTTP status) for telegram / unauthorized / conflict. */
  declare readonly status?: number;
  /** Telegram error description for telegram / unauthorized / conflict. */
  declare readonly description?: string;

  constructor(
    code: DomofonErrorCode,
    message?: string,
    opts: { status?: number; description?: string; cause?: unknown } = {},
  ) {
    super(message ?? code, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "DomofonError";
    this.code = code;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.description !== undefined) this.description = opts.description;
  }
}

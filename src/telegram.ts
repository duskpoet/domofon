/** Minimal Telegram Bot API client on plain fetch. */

export class TelegramError extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`Telegram API error ${status}: ${description}`);
    this.name = "TelegramError";
  }
}

type ApiResponse<T> =
  | { ok: true; result: T }
  | { ok: false; error_code: number; description: string; parameters?: { retry_after?: number } };

export interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number };
  caption?: string;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  callback_query?: TgCallbackQuery;
}

export class TelegramApi {
  readonly #url: string;

  constructor(token: string, apiBase: string) {
    this.#url = `${apiBase.replace(/\/+$/, "")}/bot${token}/`;
  }

  async call<T>(
    method: string,
    params?: Record<string, unknown> | FormData,
    signal?: AbortSignal,
  ): Promise<T> {
    const init: RequestInit = { method: "POST" };
    if (signal) init.signal = signal;
    if (params instanceof FormData) {
      init.body = params;
    } else if (params) {
      init.body = JSON.stringify(params);
      init.headers = { "content-type": "application/json" };
    }
    const res = await fetch(this.#url + method, init);
    let body: ApiResponse<T> | undefined;
    try {
      body = (await res.json()) as ApiResponse<T>;
    } catch {
      // non-JSON body (proxy error page etc.); fall through with the HTTP status
    }
    if (body?.ok) return body.result;
    throw new TelegramError(
      body?.error_code ?? res.status,
      body?.description ?? (res.statusText || "invalid response"),
      body?.parameters?.retry_after,
    );
  }
}

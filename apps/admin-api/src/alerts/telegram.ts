// Alert channel: noop or Telegram. Same shape as the mail provider (billing/providers/mailer.ts): the
// noop channel fails closed, a delivery failure is thrown and never reported as sent.

export class AlertDeliveryError extends Error {
  // `code` is the only detail: a fixed word or `telegram_http_<status>`. Never a URL, a body or the token.
  // `retryAfterMs` is what Telegram asked for on a 429, if it said.
  constructor(
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = 'AlertDeliveryError';
  }
}

export interface AlertChannel {
  // false for noop: callers skip the work and never record anything as sent.
  readonly enabled: boolean;
  send(text: string): Promise<void>;
}

export class NoopAlertChannel implements AlertChannel {
  readonly enabled = false;
  async send(): Promise<void> {
    throw new AlertDeliveryError('channel_not_configured');
  }
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;

export interface TelegramOptions {
  token: string;
  chatId: string;
  fetchFn?: FetchLike;
  // Tests point this at a local fake server; production never sets it.
  baseUrl?: string;
  timeoutMs?: number;
  // Total tries, first included (1 to 5). Only a timeout, a network error, 429 and 5xx are tried again.
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const retryable = (status: number) => status === 429 || status >= 500;
// A 429 asks for a pause; longer than this is not waited for inside one send, it goes back to the caller.
const MAX_INLINE_WAIT_MS = 30_000;

async function retryAfterMs(res: { json?: () => Promise<unknown> }): Promise<number | undefined> {
  try {
    const body = (await res.json?.()) as { parameters?: { retry_after?: unknown } } | undefined;
    const s = body?.parameters?.retry_after;
    return typeof s === 'number' && Number.isFinite(s) && s > 0 ? Math.ceil(s * 1000) : undefined;
  } catch {
    return undefined;
  }
}

export class TelegramAlertChannel implements AlertChannel {
  readonly enabled = true;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: TelegramOptions) {
    this.fetchFn = o.fetchFn ?? ((globalThis as { fetch?: FetchLike }).fetch as FetchLike);
    this.timeoutMs = o.timeoutMs ?? 5000;
    this.maxAttempts = Math.min(Math.max(o.maxAttempts ?? 3, 1), 5);
    this.sleep = o.sleep ?? wait;
  }

  // The token must not leave through JSON.stringify, String() or console.log of the channel or a config holding it.
  toJSON(): { provider: string } {
    return { provider: 'telegram' };
  }
  toString(): string {
    return 'TelegramAlertChannel';
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'TelegramAlertChannel';
  }

  async send(text: string): Promise<void> {
    let code = 'telegram_network';
    let askedMs: number | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (attempt > 1) await this.sleep(askedMs !== undefined ? Math.min(askedMs, MAX_INLINE_WAIT_MS) : 500 * (attempt - 1));
      askedMs = undefined;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchFn(`${this.o.baseUrl ?? 'https://api.telegram.org'}/bot${this.o.token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: this.o.chatId, text, disable_web_page_preview: true }),
          signal: ctl.signal,
        });
        if (res.ok) return;
        code = `telegram_http_${res.status}`;
        if (res.status === 429) askedMs = await retryAfterMs(res);
        if (!retryable(res.status)) break;
      } catch (err) {
        // The caught error is dropped on purpose: a fetch error can quote the request URL, which holds the token.
        code = ctl.signal.aborted || (err as { name?: string })?.name === 'AbortError' ? 'telegram_timeout' : 'telegram_network';
      } finally {
        clearTimeout(timer);
      }
    }
    throw new AlertDeliveryError(code, askedMs);
  }
}

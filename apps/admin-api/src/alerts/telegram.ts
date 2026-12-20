// Alert channel: noop or Telegram. Same shape as the mail provider (billing/providers/mailer.ts): the
// noop channel fails closed, a delivery failure is thrown and never reported as sent.

export class AlertDeliveryError extends Error {
  // `code` is the only detail: a fixed word or `telegram_http_<status>`. Never a URL, a body or the token.
  constructor(readonly code: string) {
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

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export interface TelegramOptions {
  token: string;
  chatId: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  // Total tries, first included. Only a timeout, a network error, 429 and 5xx are tried again.
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const retryable = (status: number) => status === 429 || status >= 500;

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

  async send(text: string): Promise<void> {
    let code = 'telegram_network';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (attempt > 1) await this.sleep(500 * (attempt - 1));
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchFn(`https://api.telegram.org/bot${this.o.token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: this.o.chatId, text, disable_web_page_preview: true }),
          signal: ctl.signal,
        });
        if (res.ok) return;
        code = `telegram_http_${res.status}`;
        if (!retryable(res.status)) break;
      } catch (err) {
        // The caught error is dropped on purpose: a fetch error can quote the request URL, which holds the token.
        code = ctl.signal.aborted || (err as { name?: string })?.name === 'AbortError' ? 'telegram_timeout' : 'telegram_network';
      } finally {
        clearTimeout(timer);
      }
    }
    throw new AlertDeliveryError(code);
  }
}

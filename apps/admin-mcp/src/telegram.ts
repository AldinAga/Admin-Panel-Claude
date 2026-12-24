// Notice after an executed sensitive action, through the same Telegram bot and chat as admin-api's alerts
// (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID). The text carries only: the kind of action, the tool name, the time,
// the channel "mcp" and the first characters of the key. Never a client name, a parameter or the key itself.

export interface Notifier {
  readonly enabled: boolean;
  send(text: string): Promise<void>;
}

export const noopNotifier: Notifier = { enabled: false, send: async () => undefined };

export interface TelegramNotifierOptions {
  token: string;
  chatId: string;
  // Tests point this at a local fake; production leaves it unset.
  baseUrl?: string;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export class TelegramNotifier implements Notifier {
  readonly enabled = true;
  constructor(private readonly o: TelegramNotifierOptions) {}

  // The token must not leave through JSON.stringify, String() or console.log of the notifier.
  toJSON(): { provider: string } {
    return { provider: 'telegram' };
  }
  toString(): string {
    return 'TelegramNotifier';
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'TelegramNotifier';
  }

  async send(text: string): Promise<void> {
    try {
      const res = await fetch(`${this.o.baseUrl ?? 'https://api.telegram.org'}/bot${this.o.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.o.chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000),
      });
      if (!res.ok) this.o.log?.(`telegram notice failed: http ${res.status}`);
    } catch {
      // The caught error is dropped on purpose: a fetch error can quote the request URL, which holds the token.
      this.o.log?.('telegram notice failed: network or timeout');
    }
  }
}

export function notifierFromEnv(env: NodeJS.ProcessEnv, log: (line: string) => void): Notifier {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) {
    log('warning: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set; sensitive actions run without a Telegram notice');
    return noopNotifier;
  }
  return new TelegramNotifier({ token, chatId, log });
}

// A sensitive request was sent but no answer arrived (timeout or reset): it may or may not have been applied.
export function unknownOutcomeText(tool: string, title: string, keyPrefix: string, at: Date): string {
  return `MCP: ishod osetljive radnje je NEPOZNAT\nOsetljiva radnja je poslata, ali odgovor nije stigao. Proverite stanje u adminu pre ponavljanja.\nAlat: ${tool} (${title})\nKanal: mcp\nKljuc: ${keyPrefix}...\nVreme: ${at.toISOString()}`;
}

export function noticeText(tool: string, title: string, keyPrefix: string, at: Date): string {
  return `MCP: izvrsena osetljiva radnja\nAlat: ${tool} (${title})\nKanal: mcp\nKljuc: ${keyPrefix}...\nVreme: ${at.toISOString()}`;
}

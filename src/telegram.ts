import type { TelegramConfig } from './config.ts';

export class TelegramError extends Error {
  name = 'TelegramError';
}

/** Posts plain-text messages to a Telegram chat or channel through the Bot API. */
export class TelegramNotifier {
  readonly #config: TelegramConfig;
  readonly #fetch: typeof globalThis.fetch;

  constructor(config: TelegramConfig, fetch: typeof globalThis.fetch = globalThis.fetch) {
    this.#config = config;
    this.#fetch = fetch;
  }

  async send(text: string, signal?: AbortSignal): Promise<void> {
    const { token, chatId, timeoutMs } = this.#config;
    const deadline = AbortSignal.timeout(timeoutMs);
    // The token is part of the URL, so errors below never include the URL or the raw fetch error.
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    let response: Response;
    let data: unknown;
    try {
      response = await this.#fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      data = await response.json();
    } catch {
      throw new TelegramError(deadline.aborted ? 'request timed out' : 'request failed');
    }
    if (!response.ok || (data as { ok?: unknown } | null)?.ok !== true) {
      throw new TelegramError(`request returned HTTP ${response.status}`);
    }
  }
}

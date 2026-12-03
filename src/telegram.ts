import type { TelegramConfig } from './config.ts';
import { ServiceError } from './errors.ts';
import type { Notifier } from './orchestrator.ts';
import { postJson } from './requests.ts';

/** Posts plain-text messages to a Telegram chat or channel through the Bot API. */
export class TelegramNotifier implements Notifier {
  readonly #config: TelegramConfig;
  readonly #fetch: typeof globalThis.fetch;

  constructor(config: TelegramConfig, fetch: typeof globalThis.fetch = globalThis.fetch) {
    this.#config = config;
    this.#fetch = fetch;
  }

  async send(text: string, signal?: AbortSignal): Promise<void> {
    const { token, chatId, timeoutMs } = this.#config;
    // The token is part of the URL; postJson's errors never include it.
    const response = await postJson(this.#fetch, `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text }, { label: 'request', timeoutMs, signal });
    if (!response.ok || (response.data as { ok?: unknown } | null)?.ok !== true) {
      throw new ServiceError(`request returned HTTP ${response.status}`);
    }
  }
}

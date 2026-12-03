import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServiceError } from '../src/errors.ts';
import { TelegramNotifier } from '../src/telegram.ts';

const token = '123456:ABCdefGhIJKlmNoPQRsTUVwxyZ-0123456789';
const config = { token, chatId: '@plug_alerts', timeoutMs: 1000 };

test('posts the message to the configured chat through the Bot API', async () => {
  const calls: { url: string; body: unknown }[] = [];
  const notifier = new TelegramNotifier(config, async (url, request) => {
    calls.push({ url: String(url), body: JSON.parse(String(request?.body)) });
    return Response.json({ ok: true, result: {} });
  });
  await notifier.send('🔴 Grid OFF: Matter node 1 switched OFF');
  assert.deepEqual(calls, [{
    url: `https://api.telegram.org/bot${token}/sendMessage`,
    body: { chat_id: '@plug_alerts', text: '🔴 Grid OFF: Matter node 1 switched OFF' },
  }]);
});

test('reports rejections and network failures without the token', async () => {
  const replies: (() => Response | Promise<Response>)[] = [
    () => Response.json({ ok: false, description: 'Forbidden: bot is not a member of the channel chat' }, { status: 403 }),
    () => Response.json({ ok: false }),
    () => { throw new TypeError(`fetch failed for https://api.telegram.org/bot${token}/sendMessage`); },
  ];
  const notifier = new TelegramNotifier(config, async () => replies.shift()!());
  for (const message of ['request returned HTTP 403', 'request returned HTTP 200', 'request failed to return a JSON response']) {
    await assert.rejects(notifier.send('text'), error => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.message, message);
      assert.ok(!error.message.includes(token.split(':')[1]!));
      return true;
    });
  }
});

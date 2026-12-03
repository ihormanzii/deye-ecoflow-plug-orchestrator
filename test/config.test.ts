import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, readConfig } from '../src/config.ts';

// A complete, self-contained configuration, so the tests never depend on a local .env.
const env = {
  DEYE_API_URL: 'https://deye.example', DEYE_APP_ID: 'app', DEYE_APP_SECRET: 'secret',
  DEYE_EMAIL: 'test@example.test', DEYE_PASSWORD: 'password', DEYE_DEVICE_SN: 'inverter',
  DEYE_GRID_VOLTAGE_KEYS: 'grid-voltage', GRID_OFF_MAX_VOLTS: '20', GRID_ON_MIN_VOLTS: '180',
  TELEMETRY_MAX_AGE_SECONDS: '600', POLL_INTERVAL_SECONDS: '300', REQUEST_TIMEOUT_SECONDS: '15',
  MATTER_STORAGE_PATH: '/data/matter', MATTER_NODE_IDS: '1,2',
  MATTER_COMMISSIONING_TIMEOUT_SECONDS: '45', MATTER_OPERATION_TIMEOUT_SECONDS: '15', LOG_LEVEL: 'INFO',
};

test('loads optional Matter IPv4 addresses for configured node IDs', () => {
  assert.equal(readConfig(env).matter.ipv4Addresses.size, 0);
  const config = readConfig({ ...env, MATTER_NODE_IPV4_ADDRESSES: '1=192.0.2.10:5540,2=192.0.2.11:5541' });
  assert.deepEqual([...config.matter.ipv4Addresses], [
    [1n, { ip: '192.0.2.10', port: 5540, type: 'udp' }],
    [2n, { ip: '192.0.2.11', port: 5541, type: 'udp' }],
  ]);
});

test('rejects invalid addresses, ports, duplicate IDs, and unknown IDs', () => {
  for (const value of ['1=host:5540', '1=192.0.2.10:0', '1=192.0.2.10:65536',
    '1=192.0.2.10:5540,1=192.0.2.11:5540', '3=192.0.2.10:5540']) {
    assert.throws(() => readConfig({ ...env, MATTER_NODE_IPV4_ADDRESSES: value }), ConfigError);
  }
});

test('Telegram notifications are optional but need both a bot token and a chat ID', () => {
  assert.equal(readConfig(env).telegram, undefined);
  const token = '123456:ABCdefGhIJKlmNoPQRsTUVwxyZ-0123456789';
  for (const chatId of ['@plug_alerts', '-1001234567890']) {
    assert.deepEqual(readConfig({ ...env, TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId }).telegram,
      { token, chatId, timeoutMs: 15_000 });
  }
  for (const partial of [{ TELEGRAM_BOT_TOKEN: token }, { TELEGRAM_CHAT_ID: '@plug_alerts' },
    { TELEGRAM_BOT_TOKEN: 'not-a-token', TELEGRAM_CHAT_ID: '@plug_alerts' },
    { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: 'plug alerts' }]) {
    assert.throws(() => readConfig({ ...env, ...partial }), ConfigError);
  }
});

test('optional plug names must belong to configured node IDs', () => {
  assert.equal(readConfig(env).matter.nodeNames.size, 0);
  for (const value of ['', '  ']) assert.equal(readConfig({ ...env, MATTER_NODE_NAMES: value }).matter.nodeNames.size, 0);
  const config = readConfig({ ...env, MATTER_NODE_NAMES: '1=Main Bedroom Lodgia, 2 = Kitchen Lodgia' });
  assert.deepEqual([...config.matter.nodeNames], [[1n, 'Main Bedroom Lodgia'], [2n, 'Kitchen Lodgia']]);
  for (const value of ['1=', '=Kitchen', 'Kitchen', '3=Hall', '1=A,1=B', `1=${'x'.repeat(65)}`]) {
    assert.throws(() => readConfig({ ...env, MATTER_NODE_NAMES: value }), ConfigError);
  }
});

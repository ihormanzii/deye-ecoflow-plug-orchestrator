import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { ConfigError, readConfig } from '../src/config.ts';

const env = {
  ...parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8')),
  DEYE_APP_ID: 'app', DEYE_APP_SECRET: 'secret', DEYE_EMAIL: 'test@example.test',
  DEYE_PASSWORD: 'password', DEYE_DEVICE_SN: 'inverter', DEYE_GRID_VOLTAGE_KEYS: 'grid-voltage',
  MATTER_NODE_IDS: '1,2',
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

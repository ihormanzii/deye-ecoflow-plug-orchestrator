import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DeyeClient, GRID_OFF, GRID_ON, UNKNOWN, gridStatus } from '../src/deye.js';

const now = 1_800_000_000;
const grid = { keys: ['GridVoltageL1L2', 'GridVoltageL2L3'], offMax: 20, onMin: 180, maxAge: 600 };
const device = (values, fields = {}) => ({
  collectionTime: now - 30,
  dataList: values.map((value, i) => ({ key: grid.keys[i], unit: 'V', value })),
  ...fields,
});
const state = (data, settings = grid) => gridStatus(data, settings, now).state;

test('classifies fresh voltage using all configured grid phases', () => {
  assert.equal(state(device(['230.10', '235'])), GRID_ON);
  assert.equal(state(device(['0', 20])), GRID_OFF);
  assert.equal(state(device(['0', 230])), UNKNOWN);
  assert.equal(state(device(['0', 150])), UNKNOWN);
});

test('a zero is valid only with all required voltage readings present', () => {
  assert.equal(state(device(['0'])), UNKNOWN);
  assert.equal(state(device(['0', ''])), UNKNOWN);
  assert.equal(state(device(['0', null])), UNKNOWN);
  assert.equal(state(device(['0', false])), UNKNOWN);
  assert.equal(state(device(['0', '-1'])), UNKNOWN);
  for (const unit of ['W', '', null]) {
    assert.equal(state(device([], { dataList: grid.keys.map(key => ({ key, unit, value: '0' })) })), UNKNOWN);
  }
  const duplicated = device(['0', '0']);
  duplicated.dataList.push(duplicated.dataList[0]);
  assert.equal(state(duplicated), UNKNOWN);
});

test('never substitutes grid power, offline, stale or future telemetry for an outage', () => {
  assert.equal(state(device([], { dataList: [{ key: 'GridPower', unit: 'W', value: '0' }] })), UNKNOWN);
  assert.equal(state(device([0, 0], { collectionTime: now - 601 })), UNKNOWN);
  assert.equal(state(device([0, 0], { collectionTime: now + 1 })), UNKNOWN);
  assert.equal(state(device([0, 0], { collectionTime: null })), UNKNOWN);
  assert.equal(state(device([0, 0], { deviceState: 3 })), UNKNOWN);
  assert.equal(state(undefined), UNKNOWN);
});

test('uses the documented REST requests and renews a rejected bearer token once', async () => {
  const config = {
    apiUrl: 'https://deye.example', appId: 'example-id', appSecret: 'example-secret',
    email: 'example@example.test', password: 'example-password', deviceSn: 'inverter', timeoutMs: 1000, grid,
  };
  const calls = [];
  const responses = [
    { success: true, accessToken: 'Bearer original', expiresIn: '3600' },
    { success: false, code: '2101019' },
    { success: true, accessToken: 'renewed', expiresIn: '3600' },
    { success: true, deviceDataList: [device([0, 0], { deviceSn: 'different-inverter' }),
      device([230, 230], { collectionTime: Math.floor(Date.now() / 1000) - 1, deviceSn: 'inverter' })] },
    { success: true, deviceDataList: [] },
  ];
  const client = new DeyeClient(config, async (url, request) => {
    calls.push({ path: new URL(url, config.apiUrl).pathname, query: url.search, ...request });
    return Response.json(responses.shift());
  });

  assert.equal((await client.getGridStatus()).state, GRID_ON);
  assert.equal((await client.getGridStatus()).state, UNKNOWN);
  assert.deepEqual(calls.map(c => c.path), [
    '/v1.0/account/token', '/v1.0/device/latest', '/v1.0/account/token', '/v1.0/device/latest', '/v1.0/device/latest',
  ]);
  assert.equal(calls[0].query, '?appId=example-id');
  assert.deepEqual(JSON.parse(calls[0].body), {
    appSecret: config.appSecret, email: config.email, password: createHash('sha256').update(config.password).digest('hex'),
  });
  assert.equal(calls[1].headers.authorization, 'Bearer original');
  assert.equal(calls[3].headers.authorization, 'Bearer renewed');
  assert.deepEqual(JSON.parse(calls[3].body), { deviceList: ['inverter'], deviceType: 'INVERTER' });
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { DeyeConfig, GridConfig } from '../src/config.ts';
import { DeyeClient, DeyeError, GRID_OFF, GRID_ON, UNKNOWN, gridStatus } from '../src/deye.ts';

const now = 1_800_000_000;
const grid: GridConfig = { keys: ['GridVoltageL1L2', 'GridVoltageL2L3'], offMax: 20, onMin: 180, maxAge: 600 };
const device = (values: unknown[], fields: Record<string, unknown> = {}) => ({
  collectionTime: now - 30,
  dataList: values.map((value, i: number) => ({ key: grid.keys[i], unit: 'V', value })),
  ...fields,
});
const state = (data: unknown, settings = grid) => gridStatus(data, settings, now).state;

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
  duplicated.dataList.push(duplicated.dataList[0]!);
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
  const config: DeyeConfig = {
    apiUrl: 'https://deye.example', appId: 'example-id', appSecret: 'example-secret',
    email: 'example@example.test', password: 'example-password', deviceSn: 'inverter', timeoutMs: 1000, grid,
  };
  const calls: { path: string; query: string; headers: Record<string, string>; body: string }[] = [];
  const responses = [
    { success: true, accessToken: 'Bearer original', expiresIn: '3600' },
    { success: false, code: '2101019' },
    { success: true, accessToken: 'renewed', expiresIn: '3600' },
    { success: true, deviceDataList: [device([0, 0], { deviceSn: 'different-inverter' }),
      device([230, 230], { collectionTime: Math.floor(Date.now() / 1000) - 1, deviceSn: 'inverter' })] },
    { success: true, deviceDataList: [] },
  ];
  const client = new DeyeClient(config, async (input, request) => {
    const url = input as URL;
    calls.push({
      path: url.pathname, query: url.search,
      headers: request?.headers as Record<string, string>, body: request?.body as string,
    });
    return Response.json(responses.shift());
  });

  assert.equal((await client.getGridStatus()).state, GRID_ON);
  assert.equal((await client.getGridStatus()).state, UNKNOWN);
  assert.deepEqual(calls.map(c => c.path), [
    '/v1.0/account/token', '/v1.0/device/latest', '/v1.0/account/token', '/v1.0/device/latest', '/v1.0/device/latest',
  ]);
  assert.equal(calls[0]?.query, '?appId=example-id');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), {
    appSecret: config.appSecret, email: config.email, password: createHash('sha256').update(config.password).digest('hex'),
  });
  assert.equal(calls[1]?.headers.authorization, 'Bearer original');
  assert.equal(calls[3]?.headers.authorization, 'Bearer renewed');
  assert.deepEqual(JSON.parse(calls[3]?.body ?? ''), { deviceList: ['inverter'], deviceType: 'INVERTER' });
});

const clientConfig: DeyeConfig = {
  apiUrl: 'https://deye.example', appId: 'example-id', appSecret: 'example-secret',
  email: 'example@example.test', password: 'example-password', deviceSn: 'inverter', timeoutMs: 1000, grid,
};

// Each response is a Response, a Response-like object, or a JSON body (anything with `success`).
function scriptedClient(responses: object[]) {
  const paths: string[] = [];
  const client = new DeyeClient(clientConfig, async input => {
    paths.push((input as URL).pathname);
    const next = responses.shift() ?? {};
    return (next instanceof Response || !('success' in next) ? next : Response.json(next)) as Response;
  });
  return { client, paths };
}

test('classifies credential rejection as an auth failure and server errors as transient', async () => {
  let cancelled = false;
  const serverError = { ok: false, status: 503, body: { cancel: async () => { cancelled = true; } } };
  const { client } = scriptedClient([
    { success: false, code: '2101006' },
    new Response('denied', { status: 403 }),
    serverError,
    { success: true, accessToken: 'token', expiresIn: '-1' },
  ]);

  for (const kind of ['auth', 'auth', undefined, 'auth']) {
    await assert.rejects(client.getGridStatus(), error => error instanceof DeyeError && error.kind === kind);
  }
  assert.equal(cancelled, true);
});

test('treats a token rejected again right after renewal as an auth failure', async () => {
  const { client, paths } = scriptedClient([
    { success: true, accessToken: 'first', expiresIn: '3600' },
    new Response('', { status: 401 }),
    { success: true, accessToken: 'second', expiresIn: '3600' },
    { success: false, code: '2101019' },
  ]);
  await assert.rejects(client.getGridStatus(), error => error instanceof DeyeError && error.kind === 'auth');
  assert.equal(paths.length, 4);
});

test('a rejected telemetry request is not mistaken for a login failure', async () => {
  const { client } = scriptedClient([
    { success: true, accessToken: 'token', expiresIn: '3600' },
    { success: false, code: '2104001' },
  ]);
  await assert.rejects(client.getGridStatus(), error => error instanceof DeyeError && error.kind === 'rejected');
});

test('renews the token up to one minute before it expires', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const token = { success: true, accessToken: 'token', expiresIn: '600' };
  const empty = { success: true, deviceDataList: [] };
  const { client, paths } = scriptedClient([token, empty, empty, token, empty]);

  await client.getGridStatus();
  t.mock.timers.setTime(539_000);
  await client.getGridStatus();
  t.mock.timers.setTime(541_000);
  await client.getGridStatus();
  assert.deepEqual(paths, [
    '/v1.0/account/token', '/v1.0/device/latest', '/v1.0/device/latest', '/v1.0/account/token', '/v1.0/device/latest',
  ]);
});

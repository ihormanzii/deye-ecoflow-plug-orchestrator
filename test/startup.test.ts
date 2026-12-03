import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeyeError } from '../src/deye.ts';
import { MatterError } from '../src/errors.ts';
import { type Startup, runStartupChecks } from '../src/startup.ts';

function setup(overrides: Partial<Startup> = {}) {
  const logs: string[] = [];
  const sent: string[] = [];
  const startup: Startup = {
    deye: { authenticate: async () => {}, checkPlant: async () => {} },
    matter: { readPlug: async id => id === 1n },
    notifier: { send: async text => { sent.push(text); } },
    nodeIds: [1n, 2n],
    nodeNames: new Map([[1n, 'Kitchen']]),
    log: { info: message => logs.push(`INFO ${message}`), warn: message => logs.push(`WARN ${message}`) },
    ...overrides,
  };
  return { startup, logs, sent };
}

test('logs every step in order and sends nothing when all checks pass', async () => {
  const { startup, logs, sent } = setup();
  await runStartupChecks(startup);
  assert.deepEqual(logs, [
    'INFO Deye Cloud API token fetch: OK',
    'INFO Deye Cloud API plant info fetch: OK',
    'INFO EcoFlow SmartPlug Kitchen state fetch connection check: OK',
    'INFO EcoFlow SmartPlug Kitchen current state: UP',
    'INFO EcoFlow SmartPlug Matter node 2 state fetch connection check: OK',
    'INFO EcoFlow SmartPlug Matter node 2 current state: DOWN',
  ]);
  assert.deepEqual(sent, []);
});

test('a token failure is logged and posted, and the plant check is skipped', async () => {
  let plantChecked = false;
  const { startup, logs, sent } = setup({
    deye: {
      authenticate: async () => { throw new DeyeError('Deye authentication was rejected', 'auth'); },
      checkPlant: async () => { plantChecked = true; },
    },
  });
  await runStartupChecks(startup);
  assert.equal(plantChecked, false);
  assert.deepEqual(logs.slice(0, 2), [
    'WARN Deye Cloud API token fetch: FAIL (Deye authentication was rejected)',
    'WARN Deye Cloud API plant info fetch: FAIL (skipped without a Deye Cloud API token)',
  ]);
  assert.deepEqual(sent, ['⚠️ Deye Cloud API token fetch: FAIL (Deye authentication was rejected)']);
});

test('a plant failure is logged and posted', async () => {
  const { startup, logs, sent } = setup({
    deye: { authenticate: async () => {}, checkPlant: async () => { throw new DeyeError('the Deye logger is offline'); } },
  });
  await runStartupChecks(startup);
  assert.equal(logs[1], 'WARN Deye Cloud API plant info fetch: FAIL (the Deye logger is offline)');
  assert.deepEqual(sent, ['⚠️ Deye Cloud API plant info fetch: FAIL (the Deye logger is offline)']);
});

test('unreachable and UNKNOWN plugs are logged and posted together, without leaking raw errors', async () => {
  const { startup, logs, sent } = setup({
    matter: {
      readPlug: async id => {
        if (id === 1n) throw new MatterError('no response within 15 s', { unreachable: true });
        return undefined;
      },
    },
  });
  await runStartupChecks(startup);
  assert.deepEqual(logs.slice(2), [
    'WARN EcoFlow SmartPlug Kitchen state fetch connection check: FAIL (no response within 15 s)',
    'INFO EcoFlow SmartPlug Matter node 2 state fetch connection check: OK',
    'WARN EcoFlow SmartPlug Matter node 2 current state: UNKNOWN',
    'WARN EcoFlow SmartPlug startup check: 2 of 2 plugs not reachable or UNKNOWN',
  ]);
  assert.deepEqual(sent, [
    '⚠️ EcoFlow SmartPlug startup check failed:\n - Kitchen: not reachable (no response within 15 s)\n - Matter node 2: state UNKNOWN',
  ]);

  const raw = setup({ matter: { readPlug: async () => { throw new Error('secret detail'); } }, nodeIds: [1n] });
  await runStartupChecks(raw.startup);
  assert.ok(!raw.logs.concat(raw.sent).some(line => line.includes('secret')));
});

test('works without Telegram and survives a failing notifier', async () => {
  const failing = setup({
    deye: { authenticate: async () => { throw new DeyeError('Deye authentication timed out'); }, checkPlant: async () => {} },
    notifier: { send: async () => { throw new DeyeError('request returned HTTP 403'); } },
  });
  await runStartupChecks(failing.startup);
  assert.ok(failing.logs.includes('WARN Telegram notification failed (request returned HTTP 403)'));
  assert.equal(failing.logs.at(-1), 'INFO EcoFlow SmartPlug Matter node 2 current state: DOWN');

  const silent = setup({ notifier: undefined, matter: { readPlug: async () => undefined } });
  await runStartupChecks(silent.startup);
  assert.equal(silent.logs.at(-1), 'WARN EcoFlow SmartPlug startup check: 2 of 2 plugs not reachable or UNKNOWN');
});

test('stops quietly on shutdown', async () => {
  const shutdown = new AbortController();
  const { startup, logs, sent } = setup({
    signal: shutdown.signal,
    deye: { authenticate: async () => { shutdown.abort(); throw new Error('AbortError'); }, checkPlant: async () => {} },
  });
  await runStartupChecks(startup);
  assert.deepEqual(logs, []);
  assert.deepEqual(sent, []);
});

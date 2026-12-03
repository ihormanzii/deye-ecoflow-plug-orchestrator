import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeyeError, GRID_OFF, GRID_ON, type GridStatus, UNKNOWN } from '../src/deye.ts';
import { MatterError, ServiceError } from '../src/errors.ts';
import { type Cycle, runCycle, switchMessage } from '../src/orchestrator.ts';

type GetGridStatus = Cycle['deye']['getGridStatus'];
type SyncPlug = Cycle['matter']['syncPlug'];

function setup(getGridStatus: GetGridStatus, syncPlug: SyncPlug = async () => false) {
  const messages: string[] = [];
  const cycle: Cycle = {
    deye: { getGridStatus }, matter: { syncPlug }, nodeIds: [1n, 2n, 3n],
    log: { info: message => messages.push(message), warn: message => messages.push(message) },
  };
  return { cycle, messages };
}

test('uses the desired state for every plug and retries failures on the next cycle', async () => {
  let status: GridStatus = { state: GRID_OFF };
  let unreachable = true;
  const requests: [bigint, boolean][] = [];
  const { cycle, messages } = setup(async () => status, async (id, desired) => {
    requests.push([id, desired]);
    if (id === 1n && unreachable) throw new Error('unreachable');
    return id !== 2n;
  });
  await runCycle(cycle);
  assert.deepEqual(requests, [[1n, false], [2n, false], [3n, false]]);
  assert.deepEqual(messages.sort(), ['GRID_OFF', 'Matter node 1 operation failed (Error)', 'Matter node 3 switched OFF']);

  status = { state: GRID_ON };
  unreachable = false;
  await runCycle(cycle);
  assert.deepEqual(requests.slice(3), [[1n, true], [2n, true], [3n, true]]);
  assert.ok(messages.includes('Matter node 1 switched ON'));
  assert.ok(!messages.some(message => message.includes('node 2')));
});

test('keeps all plugs untouched when Deye reports unknown or fails', async () => {
  const reads: GetGridStatus[] = [async () => ({ state: UNKNOWN, reason: 'stale telemetry' }), async () => {
    throw new DeyeError('Deye telemetry request timed out');
  }];
  for (const read of reads) {
    let called = false;
    const { cycle, messages } = setup(read, async () => { called = true; return false; });
    await runCycle(cycle);
    assert.equal(called, false);
    assert.match(messages[0] ?? '', /^UNKNOWN/);
  }
});

test('reports health checks only for what the cycle exercised', async () => {
  const deyeAuth = 'Deye authentication rejected';
  const matterError = new MatterError('node is not commissioned');
  const timeout = new MatterError('no response within 15 s', { unreachable: true });

  let { cycle } = setup(async () => { throw new DeyeError('Deye authentication was rejected', 'auth'); });
  assert.deepEqual(await runCycle(cycle), new Map([[deyeAuth, false]]));

  ({ cycle } = setup(async () => { throw new DeyeError('Deye telemetry request timed out'); }));
  assert.deepEqual(await runCycle(cycle), new Map());

  ({ cycle } = setup(async () => ({ state: UNKNOWN, reason: 'stale telemetry' })));
  assert.deepEqual(await runCycle(cycle), new Map([[deyeAuth, true]]));

  ({ cycle } = setup(async () => ({ state: GRID_ON }), async id => {
    if (id === 2n) throw matterError;
    if (id === 3n) throw timeout;
    return false;
  }));
  assert.deepEqual(await runCycle(cycle), new Map([
    [deyeAuth, true], ['Matter node 1 unreachable', true], ['Matter node 3 unreachable', false],
  ]));
});

test('notifies once per cycle with the plugs that switched, and survives notifier failures', async () => {
  const sent: string[] = [];
  let failNotifier = false;
  const notifier = {
    send: async (text: string) => {
      if (failNotifier) throw new ServiceError('request returned HTTP 403');
      sent.push(text);
    },
  };
  let state: GridStatus = { state: GRID_OFF };
  let relays = new Map([[1n, true], [2n, true], [3n, false]]);
  const { cycle, messages } = setup(async () => state, async (id, desired) => {
    if (relays.get(id) === desired) return false;
    relays.set(id, desired);
    return true;
  });
  cycle.notifier = notifier;
  cycle.nodeNames = new Map([[1n, 'Main Bedroom Lodgia']]);

  await runCycle(cycle);
  await runCycle(cycle);
  assert.deepEqual(sent, ['🔴 Grid OFF:\n - Main Bedroom Lodgia 🔴\n - Matter node 2 🔴']);

  state = { state: GRID_ON };
  failNotifier = true;
  const checks = await runCycle(cycle);
  assert.deepEqual([...relays.values()], [true, true, true]);
  assert.equal(checks.get('Matter node 1 unreachable'), true);
  assert.ok(messages.includes('Telegram notification failed (request returned HTTP 403)'));

  failNotifier = false;
  relays = new Map([[1n, false], [2n, true], [3n, true]]);
  await runCycle(cycle);
  assert.deepEqual(sent.slice(1), ['🟢 Grid ON:\n - Main Bedroom Lodgia 🟢']);
});

test('plug log lines add the configured name to the node ID', async () => {
  const { cycle, messages } = setup(async () => ({ state: GRID_ON }), async id => {
    if (id === 3n) throw new MatterError('no response within 15 s', { unreachable: true });
    return true;
  });
  cycle.nodeNames = new Map([[1n, 'Main Bedroom Lodgia'], [3n, 'Kitchen Lodgia']]);
  await runCycle(cycle);
  assert.deepEqual(messages.sort(), [
    'GRID_ON', 'Matter node 1 (Main Bedroom Lodgia) switched ON', 'Matter node 2 switched ON',
    'Matter node 3 (Kitchen Lodgia) operation failed (no response within 15 s)',
  ]);
});

test('the switch message lists plugs by name, falling back to the node ID', () => {
  const names = new Map([[1n, 'Main Bedroom']]);
  assert.equal(switchMessage(false, [1n, 2n], names), '🔴 Grid OFF:\n - Main Bedroom 🔴\n - Matter node 2 🔴');
  assert.equal(switchMessage(true, [2n]), '🟢 Grid ON:\n - Matter node 2 🟢');
});

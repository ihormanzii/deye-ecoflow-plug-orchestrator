import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeyeError, GRID_OFF, GRID_ON, UNKNOWN } from '../src/deye.js';
import { runCycle } from '../src/orchestrator.js';

function setup(getGridStatus, syncPlug) {
  const messages = [];
  const cycle = {
    deye: { getGridStatus }, matter: { syncPlug }, nodeIds: [1n, 2n, 3n],
    log: { info: message => messages.push(message), warn: message => messages.push(message) },
  };
  return { cycle, messages };
}

test('uses the desired state for every plug and retries failures on the next cycle', async () => {
  let status = GRID_OFF;
  let unreachable = true;
  const requests = [];
  const { cycle, messages } = setup(async () => ({ state: status }), async (id, desired) => {
    requests.push([id, desired]);
    if (id === 1n && unreachable) throw new Error('unreachable');
    return id !== 2n;
  });
  await runCycle(cycle);
  assert.deepEqual(requests, [[1n, false], [2n, false], [3n, false]]);
  assert.deepEqual(messages.sort(), ['GRID_OFF', 'Matter node 1 operation failed (Error)', 'Matter node 3 switched OFF']);

  status = GRID_ON;
  unreachable = false;
  await runCycle(cycle);
  assert.deepEqual(requests.slice(3), [[1n, true], [2n, true], [3n, true]]);
  assert.ok(messages.includes('Matter node 1 switched ON'));
  assert.ok(!messages.some(message => message.includes('node 2')));
});

test('keeps all plugs untouched when Deye reports unknown or fails', async () => {
  for (const read of [async () => ({ state: UNKNOWN, reason: 'stale telemetry' }), async () => {
    throw new DeyeError('Deye telemetry request timed out');
  }]) {
    let called = false;
    const { cycle, messages } = setup(read, async () => { called = true; });
    await runCycle(cycle);
    assert.equal(called, false);
    assert.match(messages[0], /^UNKNOWN/);
  }
});

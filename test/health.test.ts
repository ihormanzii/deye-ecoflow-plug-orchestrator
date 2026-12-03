import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Health } from '../src/health.ts';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'health-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const messages: string[] = [];
  const log = { info: (message: string) => messages.push(message), warn: (message: string) => messages.push(message) };
  const path = join(dir, 'unhealthy');
  return { health: new Health({ log, threshold: 3, path }), path, messages };
}

const exists = (path: string) => readFile(path, 'utf8').catch(error => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));

test('reports unhealthy once after consecutive failures and clears on recovery', async t => {
  const { health, path, messages } = await setup(t);
  const fail = new Map([['Deye authentication rejected', false]]);

  await health.record(fail);
  await health.record(fail);
  assert.equal(await exists(path), undefined);
  await health.record(fail);
  await health.record(fail);
  assert.equal(await exists(path), 'Deye authentication rejected\n');
  assert.deepEqual(messages, ['Unhealthy: Deye authentication rejected for 3 consecutive checks']);

  await health.record(new Map([['Deye authentication rejected', true]]));
  assert.equal(await exists(path), undefined);
  assert.deepEqual(messages.slice(1), ['Recovered: Deye authentication rejected']);
});

test('a success resets the count and an unchecked cycle leaves it unchanged', async t => {
  const { health, path } = await setup(t);
  const plug = (ok: boolean) => new Map([['Matter node 1 unreachable', ok]]);

  for (const checks of [plug(false), plug(false), plug(true), plug(false), plug(false), new Map()]) {
    await health.record(checks);
  }
  assert.equal(await exists(path), undefined);
  await health.record(plug(false));
  assert.equal(await exists(path), 'Matter node 1 unreachable\n');
});

test('reset removes a status file left by a previous run', async t => {
  const { health, path } = await setup(t);
  for (let i = 0; i < 3; i++) await health.record(new Map([['x', false]]));
  assert.ok(await exists(path));
  await health.reset();
  assert.equal(await exists(path), undefined);
});

test('a failed status write is logged and retried on the next cycle', async t => {
  const { messages } = await setup(t);
  const health = new Health({
    log: { info: (m: string) => messages.push(m), warn: (m: string) => messages.push(m) },
    threshold: 1, path: join(tmpdir(), 'missing-dir-for-health-test', 'unhealthy'),
  });
  await health.record(new Map([['x', false]]));
  await health.record(new Map([['x', false]]));
  assert.deepEqual(messages, Array(2).fill('Could not update the health status file (ENOENT)'));
});

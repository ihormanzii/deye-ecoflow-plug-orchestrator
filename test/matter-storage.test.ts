import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importMatterBackup } from '../src/matter-storage.ts';

test('imports a backup into an empty store and preserves the active store on restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matter-backup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backup = join(root, 'backup');
  const storage = join(root, 'storage');
  const backupRecord = join(backup, 'controller', 'record');
  const activeRecord = join(storage, 'controller', 'record');
  await mkdir(join(backup, 'controller'), { recursive: true });
  await writeFile(backupRecord, 'saved pairing');

  assert.equal(await importMatterBackup(storage, backup), true);
  assert.deepEqual(await readdir(storage), ['controller']);
  assert.equal(await readFile(activeRecord, 'utf8'), 'saved pairing');

  await writeFile(activeRecord, 'active pairing');
  assert.equal(await importMatterBackup(storage, backup), false);
  assert.equal(await readFile(activeRecord, 'utf8'), 'active pairing');
  assert.equal(await readFile(backupRecord, 'utf8'), 'saved pairing');
});

test('allows startup with a missing backup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matter-backup-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = join(root, 'storage');
  assert.equal(await importMatterBackup(storage, join(root, 'missing')), false);
  assert.deepEqual(await readdir(storage), []);
});

import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function importMatterBackup(storagePath: string, backupPath: string | undefined): Promise<boolean> {
  if (!backupPath) return false;

  await mkdir(storagePath, { recursive: true, mode: 0o700 });
  const entries = await readdir(storagePath);
  // Leave the existing store in place. Temporary directories from interrupted imports are safe to skip.
  if (entries.some(name => !name.startsWith('.matter-import-'))) return false;

  const source = join(backupPath, 'controller');
  try {
    if (!(await readdir(source)).length) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }

  const staging = await mkdtemp(join(storagePath, '.matter-import-'));
  try {
    const staged = join(staging, 'controller');
    await cp(source, staged, { recursive: true });
    await rename(staged, join(storagePath, 'controller'));
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

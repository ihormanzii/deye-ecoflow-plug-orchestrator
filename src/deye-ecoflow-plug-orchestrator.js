import { setTimeout as wait } from 'node:timers/promises';
import { ConfigError, readConfig } from './config.js';
import { DeyeClient } from './deye.js';
import { Health } from './health.js';
import { importMatterBackup } from './matter-storage.js';
import { runCycle } from './orchestrator.js';

// Consecutive failed checks (one per poll) before the container reports unhealthy.
const UNHEALTHY_THRESHOLD = 3;

// Local time (TZ) with its UTC offset, e.g. 2026-12-03 01:37:23 +02:00, so DST changes stay unambiguous.
function timestamp(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const pad = value => String(value).padStart(2, '0');
  return `${local} ${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function logger(level) {
  return {
    info: message => { if (level === 'INFO') console.info(timestamp(), 'INFO', message); },
    warn: message => { if (level !== 'ERROR') console.warn(timestamp(), 'WARN', message); },
  };
}

async function main() {
  const config = readConfig(process.env);
  const log = logger(config.logLevel);
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.umask(0o077);

  try {
    if (await importMatterBackup(config.matter.storagePath, config.matter.backupPath)) {
      log.info('Imported saved Matter controller data');
    }
  } catch (error) {
    throw new ConfigError(`Could not import the Matter backup (${error?.code ?? 'Error'})`);
  }
  const health = new Health({ log, threshold: UNHEALTHY_THRESHOLD });
  await health.reset();
  const deye = new DeyeClient(config.deye);
  const { MatterController, MatterError } = await import('./matter.js');
  const matter = await MatterController.open(config.matter);
  try {
    const { pairing, nodeIds } = config.matter;
    if (pairing && !signal.aborted) {
      try {
        log.info(`Matter node ${pairing.id} ${await matter.commission(pairing, signal) ? 'commissioned' : 'already commissioned'}`);
      } catch (error) {
        if (!signal.aborted) {
          log.warn(`Matter node ${pairing.id} commissioning failed (${error instanceof MatterError ? error.message : error?.name})`);
        }
      }
    }

    while (!signal.aborted) {
      const started = performance.now();
      await health.record(await runCycle({ deye, matter, nodeIds, log, signal }));
      if (!signal.aborted) {
        await wait(Math.max(0, config.pollIntervalMs - (performance.now() - started)), undefined, { signal });
      }
    }
  } catch (error) {
    if (!signal.aborted || error?.name !== 'AbortError') throw error;
  } finally {
    await matter.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

try {
  await main();
} catch (error) {
  console.error(timestamp(), 'ERROR', error instanceof ConfigError ? error.message : `Service stopped (${error?.name ?? 'Error'})`);
  process.exitCode = 1;
}

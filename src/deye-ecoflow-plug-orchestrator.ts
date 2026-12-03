import { setTimeout as wait } from 'node:timers/promises';
import { ConfigError, readConfig } from './config.ts';
import { DeyeClient } from './deye.ts';
import { describeError } from './errors.ts';
import { Health } from './health.ts';
import { createLogger, timestamp } from './log.ts';
import { importMatterBackup } from './matter-storage.ts';
import { plugLabel, runCycle } from './orchestrator.ts';
import { runStartupChecks } from './startup.ts';
import { TelegramNotifier } from './telegram.ts';

// Consecutive failed checks (one per poll) before the container reports unhealthy.
const UNHEALTHY_THRESHOLD = 3;

async function main() {
  const config = readConfig(process.env);
  const log = createLogger(config.logLevel);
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
    throw new ConfigError(`Could not import the Matter backup (${describeError(error)})`);
  }
  const health = new Health({ log, threshold: UNHEALTHY_THRESHOLD });
  await health.reset();
  const deye = new DeyeClient(config.deye);
  const notifier = config.telegram && new TelegramNotifier(config.telegram);
  const { MatterController } = await import('./matter.ts');
  const matter = await MatterController.open(config.matter);
  try {
    const { pairing, nodeIds, nodeNames } = config.matter;
    if (pairing && !signal.aborted) {
      try {
        log.info(`${plugLabel(pairing.id, nodeNames)} ${await matter.commission(pairing, signal) ? 'commissioned' : 'already commissioned'}`);
      } catch (error) {
        if (!signal.aborted) {
          log.warn(`${plugLabel(pairing.id, nodeNames)} commissioning failed (${describeError(error)})`);
        }
      }
    }

    await runStartupChecks({ deye, matter, notifier, nodeIds, nodeNames, log, signal });

    while (!signal.aborted) {
      const started = performance.now();
      await health.record(await runCycle({ deye, matter, notifier, nodeIds, nodeNames, log, signal }));
      if (!signal.aborted) {
        await wait(Math.max(0, config.pollIntervalMs - (performance.now() - started)), undefined, { signal });
      }
    }
  } catch (error) {
    if (!signal.aborted || !(error instanceof Error && error.name === 'AbortError')) throw error;
  } finally {
    await matter.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

try {
  await main();
} catch (error) {
  console.error(timestamp(), 'ERROR', error instanceof ConfigError ? error.message : `Service stopped (${describeError(error)})`);
  process.exitCode = 1;
}

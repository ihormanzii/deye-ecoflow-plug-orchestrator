import { describeError } from './errors.ts';
import type { Logger } from './log.ts';
import { type Notifier, notify, plugName } from './orchestrator.ts';

/** What the startup checks need: narrow interfaces, so tests can pass fakes. */
export interface Startup {
  deye: { authenticate(signal?: AbortSignal): Promise<void>; checkPlant(signal?: AbortSignal): Promise<void> };
  matter: { readPlug(id: bigint, signal?: AbortSignal): Promise<boolean | undefined> };
  notifier?: Notifier | undefined;
  nodeIds: bigint[];
  nodeNames?: Map<bigint, string>;
  log: Logger;
  signal?: AbortSignal;
}

const TOKEN_CHECK = 'Deye Cloud API token fetch';
const PLANT_CHECK = 'Deye Cloud API plant info fetch';

/**
 * Checks Deye Cloud and every plug once at startup, logging each step and posting each problem to Telegram. The
 * checks only read: plugs are never switched here, and nothing here affects health or the polling that follows.
 */
export async function runStartupChecks(startup: Startup): Promise<void> {
  const { deye, matter, nodeIds, nodeNames, log, signal } = startup;

  if (await check(startup, TOKEN_CHECK, () => deye.authenticate(signal))) {
    await check(startup, PLANT_CHECK, () => deye.checkPlant(signal));
  } else if (!signal?.aborted) {
    log.warn(`${PLANT_CHECK}: FAIL (skipped without a Deye Cloud API token)`);
  }

  const problems: string[] = [];
  for (const id of nodeIds) {
    if (signal?.aborted) return;
    const plug = `EcoFlow SmartPlug ${plugName(id, nodeNames)}`;
    let on: boolean | undefined;
    try {
      on = await matter.readPlug(id, signal);
    } catch (error) {
      if (signal?.aborted) return;
      log.warn(`${plug} state fetch connection check: FAIL (${describeError(error)})`);
      problems.push(` - ${plugName(id, nodeNames)}: not reachable (${describeError(error)})`);
      continue;
    }
    log.info(`${plug} state fetch connection check: OK`);
    if (on === undefined) {
      log.warn(`${plug} current state: UNKNOWN`);
      problems.push(` - ${plugName(id, nodeNames)}: state UNKNOWN`);
    } else {
      log.info(`${plug} current state: ${on ? 'UP' : 'DOWN'}`);
    }
  }

  if (problems.length && !signal?.aborted) {
    log.warn(`EcoFlow SmartPlug startup check: ${problems.length} of ${nodeIds.length} plugs not reachable or UNKNOWN`);
    await notify(startup, ['⚠️ EcoFlow SmartPlug startup check failed:', ...problems].join('\n'));
  }
}

/** Runs one Deye step, logs OK or FAIL, and posts a failure to Telegram. Returns whether it passed. */
async function check(startup: Startup, label: string, run: () => Promise<void>): Promise<boolean> {
  const { log, signal } = startup;
  try {
    await run();
  } catch (error) {
    if (signal?.aborted) return false;
    log.warn(`${label}: FAIL (${describeError(error)})`);
    await notify(startup, `⚠️ ${label}: FAIL (${describeError(error)})`);
    return false;
  }
  log.info(`${label}: OK`);
  return true;
}

import { DeyeError, GRID_ON, UNKNOWN, type GridStatus } from './deye.ts';
import type { HealthChecks } from './health.ts';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

/** The parts of the Deye client, Matter controller and notifier a cycle uses, so tests can pass fakes. */
export interface Cycle {
  deye: { getGridStatus(signal?: AbortSignal): Promise<GridStatus> };
  matter: { syncPlug(id: bigint, desired: boolean, signal?: AbortSignal): Promise<boolean> };
  notifier?: { send(text: string, signal?: AbortSignal): Promise<void> } | undefined;
  nodeIds: bigint[];
  /** Friendly plug names for notifications; unnamed plugs appear as "Matter node <id>". */
  nodeNames?: Map<bigint, string>;
  log: Logger;
  signal?: AbortSignal;
}

const DEYE_AUTH_CHECK = 'Deye authentication rejected';
const plugCheck = (id: bigint) => `Matter node ${id} unreachable`;

// Returns the health checks this cycle could evaluate, as a map of check name to whether it passed.
// A check that was not exercised (for example plugs while the grid is UNKNOWN) is left out.
export async function runCycle({ deye, matter, notifier, nodeIds, nodeNames, log, signal }: Cycle): Promise<HealthChecks> {
  const checks: HealthChecks = new Map();
  let grid: GridStatus;
  try {
    grid = await deye.getGridStatus(signal);
  } catch (error) {
    if (signal?.aborted) return checks;
    if (error instanceof DeyeError && error.kind === 'auth') checks.set(DEYE_AUTH_CHECK, false);
    log.warn(`UNKNOWN (${error instanceof DeyeError ? error.message : 'Deye request failed'})`);
    return checks;
  }
  if (signal?.aborted) return checks;
  checks.set(DEYE_AUTH_CHECK, true);
  if (grid.state === UNKNOWN) {
    log.warn(`UNKNOWN (${grid.reason})`);
    return checks;
  }

  log.info(grid.state);
  const desired = grid.state === GRID_ON;
  const switched: bigint[] = [];
  await Promise.all(nodeIds.map(async id => {
    try {
      if (await matter.syncPlug(id, desired, signal)) {
        log.info(`Matter node ${id} switched ${desired ? 'ON' : 'OFF'}`);
        switched.push(id);
      }
      checks.set(plugCheck(id), true);
    } catch (error) {
      if (signal?.aborted) return;
      // A MatterError is one of our own checks (not commissioned, ambiguous endpoint) unless it is marked
      // unreachable; any other error is also a communication failure.
      const { name, message, unreachable } = (error ?? {}) as { name?: string; message?: string; unreachable?: boolean };
      const isMatterError = name === 'MatterError';
      if (!isMatterError || unreachable) checks.set(plugCheck(id), false);
      log.warn(`Matter node ${id} operation failed (${isMatterError ? message : name ?? 'Error'})`);
    }
  }));

  // Notify only after switching, so a slow or failing notifier never delays or blocks plug control.
  if (notifier && switched.length && !signal?.aborted) {
    const icon = desired ? '🟢' : '🔴';
    const plugs = nodeIds.filter(id => switched.includes(id))
      .map(id => ` - ${nodeNames?.get(id) ?? `Matter node ${id}`} ${icon}`);
    const text = [`${icon} Grid ${desired ? 'ON' : 'OFF'}:`, ...plugs].join('\n');
    try {
      await notifier.send(text, signal);
    } catch (error) {
      if (!signal?.aborted) {
        const reason = error instanceof Error && error.name === 'TelegramError' ? error.message : 'Error';
        log.warn(`Telegram notification failed (${reason})`);
      }
    }
  }
  return checks;
}

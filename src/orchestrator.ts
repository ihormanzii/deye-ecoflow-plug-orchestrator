import { DeyeError, GRID_ON, UNKNOWN, type GridStatus } from './deye.ts';
import { describeError, MatterError } from './errors.ts';
import type { HealthChecks } from './health.ts';
import type { Logger } from './log.ts';

export interface Notifier {
  send(text: string, signal?: AbortSignal): Promise<void>;
}

/** What one cycle needs: narrow interfaces, so tests can pass fakes. */
export interface Cycle {
  deye: { getGridStatus(signal?: AbortSignal): Promise<GridStatus> };
  matter: { syncPlug(id: bigint, desired: boolean, signal?: AbortSignal): Promise<boolean> };
  notifier?: Notifier | undefined;
  nodeIds: bigint[];
  /** Friendly plug names for notifications; unnamed plugs appear as "Matter node <id>". */
  nodeNames?: Map<bigint, string>;
  log: Logger;
  signal?: AbortSignal;
}

const DEYE_AUTH_CHECK = 'Deye authentication rejected';
const plugCheck = (id: bigint) => `Matter node ${id} unreachable`;

/** A plug's configured name, or "Matter node <id>" when it has none. */
export const plugName = (id: bigint, nodeNames?: Map<bigint, string>) => nodeNames?.get(id) ?? `Matter node ${id}`;

/** A plug for log lines: "Matter node <id>", followed by its configured name in brackets when it has one. */
export function plugLabel(id: bigint, nodeNames?: Map<bigint, string>): string {
  const name = nodeNames?.get(id);
  return name ? `Matter node ${id} (${name})` : `Matter node ${id}`;
}

/** The notification text for the plugs that switched, e.g. "🔴 Grid OFF:\n - Kitchen 🔴". */
export function switchMessage(desired: boolean, switched: bigint[], nodeNames = new Map<bigint, string>()): string {
  const icon = desired ? '🟢' : '🔴';
  const plugs = switched.map(id => ` - ${plugName(id, nodeNames)} ${icon}`);
  return [`${icon} Grid ${desired ? 'ON' : 'OFF'}:`, ...plugs].join('\n');
}

/**
 * One poll: read the grid, bring every plug to the matching state, then notify about the plugs that switched.
 * Returns the health checks this cycle could evaluate; a check that was not exercised (for example plugs while the
 * grid is UNKNOWN) is left out.
 */
export async function runCycle(cycle: Cycle): Promise<HealthChecks> {
  const checks: HealthChecks = new Map();
  const desired = await desiredPlugState(cycle, checks);
  if (desired === undefined) return checks;
  const switched = await syncPlugs(cycle, desired, checks);
  // Notify only after switching, so a slow or failing notifier never delays or blocks plug control.
  if (switched.length) await notify(cycle, switchMessage(desired, switched, cycle.nodeNames));
  return checks;
}

/** true for GRID_ON, false for GRID_OFF, undefined when the plugs must be left alone. */
async function desiredPlugState({ deye, log, signal }: Cycle, checks: HealthChecks): Promise<boolean | undefined> {
  let grid: GridStatus;
  try {
    grid = await deye.getGridStatus(signal);
  } catch (error) {
    if (signal?.aborted) return undefined;
    if (error instanceof DeyeError && error.kind === 'auth') checks.set(DEYE_AUTH_CHECK, false);
    log.warn(`UNKNOWN (${describeError(error)})`);
    return undefined;
  }
  if (signal?.aborted) return undefined;
  checks.set(DEYE_AUTH_CHECK, true);
  if (grid.state === UNKNOWN) {
    log.warn(`UNKNOWN (${grid.reason})`);
    return undefined;
  }
  log.info(grid.state);
  return grid.state === GRID_ON;
}

/** Syncs all plugs in parallel and returns the ones that switched, in configuration order. */
async function syncPlugs({ matter, nodeIds, nodeNames, log, signal }: Cycle, desired: boolean,
  checks: HealthChecks): Promise<bigint[]> {
  const switched = await Promise.all(nodeIds.map(async id => {
    try {
      const changed = await matter.syncPlug(id, desired, signal);
      checks.set(plugCheck(id), true);
      if (changed) log.info(`${plugLabel(id, nodeNames)} switched ${desired ? 'ON' : 'OFF'}`);
      return changed;
    } catch (error) {
      if (!signal?.aborted) {
        // A MatterError means the plug answered with something unusable, unless it is marked unreachable.
        if (!(error instanceof MatterError) || error.unreachable) checks.set(plugCheck(id), false);
        log.warn(`${plugLabel(id, nodeNames)} operation failed (${describeError(error)})`);
      }
      return false;
    }
  }));
  return nodeIds.filter((_, index) => switched[index]);
}

/** Sends a Telegram message if configured; a failure is logged and never retried. */
export async function notify({ notifier, log, signal }: Pick<Cycle, 'notifier' | 'log' | 'signal'>,
  text: string): Promise<void> {
  if (!notifier || signal?.aborted) return;
  try {
    await notifier.send(text, signal);
  } catch (error) {
    if (!signal?.aborted) log.warn(`Telegram notification failed (${describeError(error)})`);
  }
}

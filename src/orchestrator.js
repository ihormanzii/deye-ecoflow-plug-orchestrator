import { DeyeError, GRID_OFF, GRID_ON } from './deye.js';

export const DEYE_AUTH_CHECK = 'Deye authentication rejected';
export const plugCheck = id => `Matter node ${id} unreachable`;

// Returns the health checks this cycle could evaluate, as a map of check name to whether it passed.
// A check that was not exercised (for example plugs while the grid is UNKNOWN) is left out.
export async function runCycle({ deye, matter, nodeIds, log, signal }) {
  const checks = new Map();
  let grid;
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
  if (grid.state !== GRID_ON && grid.state !== GRID_OFF) {
    log.warn(`UNKNOWN (${grid.reason ?? 'grid state unavailable'})`);
    return checks;
  }

  log.info(grid.state);
  const desired = grid.state === GRID_ON;
  await Promise.all(nodeIds.map(async id => {
    try {
      if (await matter.syncPlug(id, desired, signal)) log.info(`Matter node ${id} switched ${desired ? 'ON' : 'OFF'}`);
      checks.set(plugCheck(id), true);
    } catch (error) {
      if (signal?.aborted) return;
      // A MatterError is one of our own checks (not commissioned, ambiguous endpoint) unless it is marked
      // unreachable; any other error is also a communication failure.
      const isMatterError = error?.name === 'MatterError';
      if (!isMatterError || error.unreachable) checks.set(plugCheck(id), false);
      log.warn(`Matter node ${id} operation failed (${isMatterError ? error.message : error?.name ?? 'Error'})`);
    }
  }));
  return checks;
}

import { DeyeError, GRID_OFF, GRID_ON } from './deye.js';

export async function runCycle({ deye, matter, nodeIds, log, signal }) {
  let grid;
  try {
    grid = await deye.getGridStatus(signal);
  } catch (error) {
    if (!signal?.aborted) log.warn(`UNKNOWN (${error instanceof DeyeError ? error.message : 'Deye request failed'})`);
    return;
  }
  if (signal?.aborted) return;
  if (grid.state !== GRID_ON && grid.state !== GRID_OFF) {
    log.warn(`UNKNOWN (${grid.reason ?? 'grid state unavailable'})`);
    return;
  }

  log.info(grid.state);
  const desired = grid.state === GRID_ON;
  await Promise.all(nodeIds.map(async id => {
    try {
      if (await matter.syncPlug(id, desired, signal)) log.info(`Matter node ${id} switched ${desired ? 'ON' : 'OFF'}`);
    } catch (error) {
      const reason = error?.name === 'MatterError' ? error.message : error?.name ?? 'Error';
      if (!signal?.aborted) log.warn(`Matter node ${id} operation failed (${reason})`);
    }
  }));
}

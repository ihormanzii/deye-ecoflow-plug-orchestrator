import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The Docker HEALTHCHECK reports unhealthy while this file exists; it lists the failing checks.
export const UNHEALTHY_FILE = join(tmpdir(), 'deye-ecoflow-plug-orchestrator-unhealthy');

// Tracks consecutive failures per check and keeps the unhealthy file in sync. The service never exits
// because of a failing check: it keeps polling and clears the file once the checks pass again.
export class Health {
  #failures = new Map();
  #reported = [];

  constructor({ log, threshold, path = UNHEALTHY_FILE }) {
    this.log = log;
    this.threshold = threshold;
    this.path = path;
  }

  async reset() {
    await rm(this.path, { force: true });
  }

  async record(checks) {
    for (const [name, passed] of checks) {
      this.#failures.set(name, passed ? 0 : (this.#failures.get(name) ?? 0) + 1);
    }
    const problems = [...this.#failures].filter(([, count]) => count >= this.threshold).map(([name]) => name);
    if (problems.length === this.#reported.length && problems.every(name => this.#reported.includes(name))) return;

    try {
      if (problems.length) await writeFile(this.path, `${problems.join('\n')}\n`);
      else await rm(this.path, { force: true });
    } catch (error) {
      this.log.warn(`Could not update the health status file (${error?.code ?? error?.name ?? 'Error'})`);
      return;
    }
    for (const name of problems.filter(name => !this.#reported.includes(name))) {
      this.log.warn(`Unhealthy: ${name} for ${this.threshold} consecutive checks`);
    }
    for (const name of this.#reported.filter(name => !problems.includes(name))) {
      this.log.info(`Recovered: ${name}`);
    }
    this.#reported = problems;
  }
}

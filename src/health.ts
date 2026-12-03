import { rm, writeFile } from 'node:fs/promises';
import type { Logger } from './orchestrator.ts';

/** Health checks one cycle evaluated, keyed by check name, valued by whether the check passed. */
export type HealthChecks = Map<string, boolean>;

// The Docker HEALTHCHECK reports unhealthy while this file exists; it lists the failing checks.
// Keep this path in sync with the Dockerfile.
const UNHEALTHY_FILE = '/tmp/deye-ecoflow-plug-orchestrator-unhealthy';

// Tracks consecutive failures per check and keeps the unhealthy file in sync. The service never exits
// because of a failing check: it keeps polling and clears the file once the checks pass again.
export class Health {
  #failures = new Map<string, number>();
  #reported: string[] = [];
  readonly log: Logger;
  readonly threshold: number;
  readonly path: string;

  constructor({ log, threshold, path = UNHEALTHY_FILE }: { log: Logger; threshold: number; path?: string }) {
    this.log = log;
    this.threshold = threshold;
    this.path = path;
  }

  async reset(): Promise<void> {
    await rm(this.path, { force: true });
  }

  async record(checks: HealthChecks): Promise<void> {
    for (const [name, passed] of checks) {
      this.#failures.set(name, passed ? 0 : (this.#failures.get(name) ?? 0) + 1);
    }
    const problems = [...this.#failures].filter(([, count]) => count >= this.threshold).map(([name]) => name);
    if (problems.length === this.#reported.length && problems.every(name => this.#reported.includes(name))) return;

    try {
      if (problems.length) await writeFile(this.path, `${problems.join('\n')}\n`);
      else await rm(this.path, { force: true });
    } catch (error) {
      const { code, name } = error as NodeJS.ErrnoException;
      this.log.warn(`Could not update the health status file (${code ?? name ?? 'Error'})`);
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

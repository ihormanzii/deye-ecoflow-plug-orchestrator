/**
 * An error whose message we wrote ourselves, so it is safe to log: it never contains secrets, URLs, response bodies
 * or raw library errors.
 */
export class ServiceError extends Error {
  name = 'ServiceError';
}

/** What may be logged about any error: our own message, otherwise only its code or name. */
export function describeError(error: unknown): string {
  if (error instanceof ServiceError) return error.message;
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return typeof code === 'string' ? code : typeof name === 'string' ? name : 'Error';
}

/**
 * A plug operation failed. Defined here rather than in matter.ts so the orchestrator can recognise it without
 * loading matter.js.
 */
export class MatterError extends ServiceError {
  name = 'MatterError';
  /** The plug did not respond, as opposed to responding with something unusable. */
  readonly unreachable: boolean;

  constructor(message: string, { unreachable = false } = {}) {
    super(message);
    this.unreachable = unreachable;
  }
}

import { ServiceError } from './errors.ts';

/** Combines an optional caller signal with a deadline; `deadline.aborted` tells a timeout apart from a cancellation. */
export function withDeadline(timeoutMs: number, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(timeoutMs);
  return { deadline, signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
}

export type JsonResponse = { ok: true; status: number; data: unknown } | { ok: false; status: number };

interface PostOptions {
  /** Prefix for error messages, e.g. "Deye telemetry request". */
  label: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  headers?: Record<string, string>;
}

/**
 * POSTs a JSON body and returns the status plus, for a successful response, the parsed JSON. The body of a failed
 * response is released unread. Timeouts, network failures and non-JSON success responses throw a ServiceError whose
 * message never includes the URL, so URLs that carry secrets stay out of the logs.
 */
export async function postJson(fetch: typeof globalThis.fetch, url: string | URL, body: unknown,
  { label, timeoutMs, signal, headers = {} }: PostOptions): Promise<JsonResponse> {
  const request = withDeadline(timeoutMs, signal);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: request.signal,
    });
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status };
    }
    return { ok: true, status: response.status, data: await response.json() };
  } catch {
    throw new ServiceError(`${label} ${request.deadline.aborted ? 'timed out' : 'failed to return a JSON response'}`);
  }
}

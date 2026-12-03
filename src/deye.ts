import { createHash } from 'node:crypto';
import type { DeyeConfig, GridConfig } from './config.ts';

export const GRID_ON = 'GRID_ON';
export const GRID_OFF = 'GRID_OFF';
export const UNKNOWN = 'UNKNOWN';

export type GridStatus =
  | { state: typeof GRID_ON | typeof GRID_OFF }
  | { state: typeof UNKNOWN; reason: string };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;

export function gridStatus(device: unknown, { keys, offMax, onMin, maxAge }: GridConfig,
  now = Date.now() / 1000): GridStatus {
  const timestamp = isObject(device) ? device.collectionTime : undefined;
  if (!isObject(device) || typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp)
      || timestamp <= 0 || timestamp > now) {
    return { state: UNKNOWN, reason: 'missing or invalid collection time' };
  }
  if (now - timestamp > maxAge) return { state: UNKNOWN, reason: 'stale telemetry' };
  // deviceState describes the inverter's connection to Deye, not the electrical grid.
  if (device.deviceState === 3) return { state: UNKNOWN, reason: 'inverter offline in Deye Cloud' };
  const { dataList } = device;
  if (!Array.isArray(dataList) || !keys.length) {
    return { state: UNKNOWN, reason: 'missing voltage telemetry' };
  }

  const readings: number[] = [];
  for (const key of keys) {
    const matches = dataList.filter((point: unknown) => isObject(point) && point.key === key) as Json[];
    const [match] = matches;
    if (matches.length !== 1 || !match) return { state: UNKNOWN, reason: 'missing or duplicate grid voltage reading' };
    const { unit, value } = match;
    const decimal = typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()));
    const voltage = decimal ? Number(value) : NaN;
    if (typeof unit !== 'string' || unit.trim() !== 'V' || !Number.isFinite(voltage) || voltage < 0) {
      return { state: UNKNOWN, reason: 'invalid grid voltage reading' };
    }
    readings.push(voltage);
  }

  if (readings.every(voltage => voltage >= onMin)) return { state: GRID_ON };
  if (readings.every(voltage => voltage <= offMax)) return { state: GRID_OFF };
  return { state: UNKNOWN, reason: 'grid voltage is inconclusive' };
}

/**
 * Why a request failed: `undefined` for transient failures, `rejected` for a definitive refusal, `token` for a
 * rejected bearer token, or `auth` when Deye refuses the account credentials.
 */
export type DeyeErrorKind = 'rejected' | 'token' | 'auth' | undefined;

export class DeyeError extends Error {
  readonly kind: DeyeErrorKind;

  constructor(message: string, kind?: DeyeErrorKind) {
    super(message);
    this.kind = kind;
  }
}

const kindOf = (error: unknown): DeyeErrorKind => (error instanceof DeyeError ? error.kind : undefined);

export class DeyeClient {
  #token: string | undefined;
  #renewAt = 0;
  readonly config: DeyeConfig;
  readonly fetch: typeof globalThis.fetch;

  constructor(config: DeyeConfig, fetch: typeof globalThis.fetch = globalThis.fetch) {
    this.config = config;
    this.fetch = fetch;
  }

  async #post(url: URL, body: unknown, label: string, signal?: AbortSignal, authorization?: string): Promise<Json> {
    const deadline = AbortSignal.timeout(this.config.timeoutMs);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (authorization) headers.authorization = authorization;

    let response: Response;
    let data: unknown;
    try {
      response = await this.fetch(url, {
        method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.ok) data = await response.json();
    } catch {
      throw new DeyeError(`${label} ${deadline.aborted ? 'timed out' : 'failed to return a JSON response'}`);
    }
    if (!response.ok) {
      // Release the unread body so the connection is freed now rather than at garbage collection.
      response.body?.cancel().catch(() => {});
      const kind = response.status === 401 ? 'token' : response.status < 500 ? 'rejected' : undefined;
      throw new DeyeError(`${label} returned HTTP ${response.status}`, kind);
    }
    if (!isObject(data) || data.success !== true) {
      const code = isObject(data) ? String(data.code) : '';
      throw new DeyeError(`${label} was rejected`, code === '2101019' ? 'token' : 'rejected');
    }
    return data;
  }

  async #authenticate(signal?: AbortSignal): Promise<string> {
    if (this.#token && Date.now() < this.#renewAt) return this.#token;
    const { apiUrl, appId, appSecret, email, password } = this.config;
    const url = new URL('/v1.0/account/token', apiUrl);
    url.searchParams.set('appId', appId);
    let data: Json;
    try {
      data = await this.#post(url, {
        appSecret, email, password: createHash('sha256').update(password).digest('hex'),
      }, 'Deye authentication', signal);
    } catch (error) {
      throw error instanceof DeyeError && error.kind ? new DeyeError(error.message, 'auth') : error;
    }
    const token = typeof data.accessToken === 'string' ? data.accessToken.trim().replace(/^Bearer\s+/i, '') : '';
    const expiresIn = Number(data.expiresIn);
    if (!token || /\s/.test(token) || !Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
      throw new DeyeError('Deye returned an invalid token or expiry', 'auth');
    }
    this.#token = `Bearer ${token}`;
    // Renew up to one minute early, while retaining most of even a short-lived token.
    this.#renewAt = Date.now() + (expiresIn - Math.min(60, expiresIn / 10)) * 1000;
    return this.#token;
  }

  async getGridStatus(signal?: AbortSignal): Promise<GridStatus> {
    const { apiUrl, deviceSn, grid } = this.config;
    const url = new URL('/v1.0/device/latest', apiUrl);
    const latest = async () => this.#post(url, { deviceList: [deviceSn], deviceType: 'INVERTER' },
      'Deye telemetry request', signal, await this.#authenticate(signal));

    let data: Json;
    try {
      data = await latest();
    } catch (error) {
      if (kindOf(error) !== 'token') throw error;
      this.#token = undefined;
      try {
        data = await latest();
      } catch (retryError) {
        throw kindOf(retryError) === 'token' ? new DeyeError('Deye rejected a freshly issued token', 'auth') : retryError;
      }
    }

    const devices = Array.isArray(data.deviceDataList)
      ? data.deviceDataList.filter((device: unknown) => isObject(device) && device.deviceSn === deviceSn) : [];
    return gridStatus(devices.length === 1 ? devices[0] : undefined, grid);
  }
}

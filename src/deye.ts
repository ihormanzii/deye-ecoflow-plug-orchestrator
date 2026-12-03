import { createHash } from 'node:crypto';
import type { DeyeConfig, GridConfig } from './config.ts';
import { ServiceError } from './errors.ts';
import { postJson } from './requests.ts';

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

export class DeyeError extends ServiceError {
  name = 'DeyeError';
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
  readonly #config: DeyeConfig;
  readonly #fetch: typeof globalThis.fetch;

  constructor(config: DeyeConfig, fetch: typeof globalThis.fetch = globalThis.fetch) {
    this.#config = config;
    this.#fetch = fetch;
  }

  // Timeouts and network failures surface as transient ServiceErrors from postJson; refusals become DeyeErrors.
  async #post(url: URL, body: unknown, label: string, signal?: AbortSignal, authorization?: string): Promise<Json> {
    const response = await postJson(this.#fetch, url, body, {
      label, timeoutMs: this.#config.timeoutMs, signal, headers: authorization ? { authorization } : {},
    });
    if (!response.ok) {
      const kind = response.status === 401 ? 'token' : response.status < 500 ? 'rejected' : undefined;
      throw new DeyeError(`${label} returned HTTP ${response.status}`, kind);
    }
    const { data } = response;
    if (!isObject(data) || data.success !== true) {
      const code = isObject(data) ? String(data.code) : '';
      throw new DeyeError(`${label} was rejected`, code === '2101019' ? 'token' : 'rejected');
    }
    return data;
  }

  async #authenticate(signal?: AbortSignal): Promise<string> {
    if (this.#token && Date.now() < this.#renewAt) return this.#token;
    const { apiUrl, appId, appSecret, email, password } = this.#config;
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

  /** Obtains a Deye Cloud access token (or reuses a valid one); throws a DeyeError of kind `auth` when refused. */
  async authenticate(signal?: AbortSignal): Promise<void> {
    await this.#authenticate(signal);
  }

  /** A request with the bearer token, renewing it once when Deye rejects it. */
  async #authorized(url: URL, body: unknown, label: string, signal?: AbortSignal): Promise<Json> {
    const request = async () => this.#post(url, body, label, signal, await this.#authenticate(signal));
    try {
      return await request();
    } catch (error) {
      if (kindOf(error) !== 'token') throw error;
      this.#token = undefined;
      try {
        return await request();
      } catch (retryError) {
        throw kindOf(retryError) === 'token' ? new DeyeError('Deye rejected a freshly issued token', 'auth') : retryError;
      }
    }
  }

  /**
   * Finds the plant holding the configured inverter and checks that the inverter and its logger are online in Deye
   * Cloud. Throws a DeyeError describing the first problem found.
   */
  async checkPlant(signal?: AbortSignal): Promise<void> {
    const { apiUrl, deviceSn } = this.#config;
    const url = new URL('/v1.0/station/listWithDevice', apiUrl);
    const size = 20;
    for (let page = 1; page <= 50; page++) {
      const data = await this.#authorized(url, { page, size }, 'Deye plant request', signal);
      const plants = Array.isArray(data.stationList) ? data.stationList.filter(isObject) : [];
      for (const plant of plants) {
        const devices = Array.isArray(plant.deviceListItems) ? plant.deviceListItems.filter(isObject) : [];
        const inverter = devices.find(device => device.deviceSn === deviceSn);
        if (!inverter) continue;
        const logger = devices.find(device => device.deviceType === 'COLLECTOR' && device.deviceId === inverter.parentId);
        if (!logger) throw new DeyeError('no Deye logger is linked to the inverter');
        if (logger.connectStatus !== 1) throw new DeyeError('the Deye logger is offline');
        if (inverter.connectStatus !== 1) throw new DeyeError('the inverter is offline in Deye Cloud');
        return;
      }
      if (plants.length < size) break;
    }
    throw new DeyeError('the inverter DEYE_DEVICE_SN was not found in any Deye plant');
  }

  async getGridStatus(signal?: AbortSignal): Promise<GridStatus> {
    const { apiUrl, deviceSn, grid } = this.#config;
    const data = await this.#authorized(new URL('/v1.0/device/latest', apiUrl),
      { deviceList: [deviceSn], deviceType: 'INVERTER' }, 'Deye telemetry request', signal);
    const devices = Array.isArray(data.deviceDataList)
      ? data.deviceDataList.filter((device: unknown) => isObject(device) && device.deviceSn === deviceSn) : [];
    return gridStatus(devices.length === 1 ? devices[0] : undefined, grid);
  }
}

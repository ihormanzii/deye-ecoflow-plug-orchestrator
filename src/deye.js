import { createHash } from 'node:crypto';

export const GRID_ON = 'GRID_ON';
export const GRID_OFF = 'GRID_OFF';
export const UNKNOWN = 'UNKNOWN';

export function gridStatus(device, { keys, offMax, onMin, maxAge }, now = Date.now() / 1000) {
  const timestamp = device?.collectionTime;
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > now) {
    return { state: UNKNOWN, reason: 'missing or invalid collection time' };
  }
  if (now - timestamp > maxAge) return { state: UNKNOWN, reason: 'stale telemetry' };
  // deviceState describes the inverter's connection to Deye, not the electrical grid.
  if (device.deviceState === 3) return { state: UNKNOWN, reason: 'inverter offline in Deye Cloud' };
  if (!Array.isArray(device.dataList) || !keys.length) {
    return { state: UNKNOWN, reason: 'missing voltage telemetry' };
  }

  const readings = [];
  for (const key of keys) {
    const matches = device.dataList.filter(point => point?.key === key);
    if (matches.length !== 1) return { state: UNKNOWN, reason: 'missing or duplicate grid voltage reading' };
    const { unit, value } = matches[0];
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

export class DeyeError extends Error {
  constructor(message, authRejected = false) {
    super(message);
    this.authRejected = authRejected;
  }
}

export class DeyeClient {
  #token;
  #renewAt = 0;

  constructor(config, fetch = globalThis.fetch) {
    this.config = config;
    this.fetch = fetch;
  }

  async #post(url, body, label, signal, authorization) {
    const deadline = AbortSignal.timeout(this.config.timeoutMs);
    const headers = { 'content-type': 'application/json' };
    if (authorization) headers.authorization = authorization;

    let response;
    let data;
    try {
      response = await this.fetch(url, {
        method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.ok) data = await response.json();
    } catch {
      throw new DeyeError(`${label} ${deadline.aborted ? 'timed out' : 'failed to return a JSON response'}`);
    }
    if (!response.ok) throw new DeyeError(`${label} returned HTTP ${response.status}`, response.status === 401);
    if (data?.success !== true) {
      throw new DeyeError(`${label} was rejected`, String(data?.code) === '2101019');
    }
    return data;
  }

  async #authenticate(signal) {
    if (this.#token && Date.now() < this.#renewAt) return;
    const { apiUrl, appId, appSecret, email, password } = this.config;
    const url = new URL('/v1.0/account/token', apiUrl);
    url.searchParams.set('appId', appId);
    const data = await this.#post(url, {
      appSecret, email, password: createHash('sha256').update(password).digest('hex'),
    }, 'Deye authentication', signal);
    const token = typeof data.accessToken === 'string' ? data.accessToken.trim().replace(/^Bearer\s+/i, '') : '';
    const expiresIn = Number(data.expiresIn);
    if (!token || /\s/.test(token) || !Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
      throw new DeyeError('Deye returned an invalid token or expiry');
    }
    this.#token = `Bearer ${token}`;
    // Renew up to one minute early, while retaining most of even a short-lived token.
    this.#renewAt = Date.now() + (expiresIn - Math.min(60, expiresIn / 10)) * 1000;
  }

  async getGridStatus(signal) {
    const { apiUrl, deviceSn, grid } = this.config;
    const url = new URL('/v1.0/device/latest', apiUrl);
    await this.#authenticate(signal);
    const latest = () => this.#post(url, { deviceList: [deviceSn], deviceType: 'INVERTER' },
      'Deye telemetry request', signal, this.#token);

    let data;
    try {
      data = await latest();
    } catch (error) {
      if (!error.authRejected) throw error;
      this.#token = undefined;
      await this.#authenticate(signal);
      data = await latest();
    }

    const devices = Array.isArray(data.deviceDataList)
      ? data.deviceDataList.filter(device => device?.deviceSn === deviceSn) : [];
    return gridStatus(devices.length === 1 ? devices[0] : undefined, grid);
  }
}

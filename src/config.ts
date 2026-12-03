import { isAbsolute } from 'node:path';
import { isIPv4 } from 'node:net';

export class ConfigError extends Error {}

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface GridConfig {
  keys: string[];
  offMax: number;
  onMin: number;
  maxAge: number;
}

export interface DeyeConfig {
  apiUrl: string;
  appId: string;
  appSecret: string;
  email: string;
  password: string;
  deviceSn: string;
  timeoutMs: number;
  grid: GridConfig;
}

export interface NetworkAddress {
  ip: string;
  port: number;
  type: 'udp';
}

export interface MatterPairing {
  id: bigint;
  code: string;
}

export interface MatterConfig {
  nodeIds: bigint[];
  nodeNames: Map<bigint, string>;
  ipv4Addresses: Map<bigint, NetworkAddress>;
  pairing: MatterPairing | undefined;
  storagePath: string;
  backupPath: string | undefined;
  commissioningTimeout: number;
  operationTimeoutMs: number;
  mdnsInterface: string | undefined;
}

export interface TelegramConfig {
  token: string;
  chatId: string;
  timeoutMs: number;
}

export interface Config {
  deye: DeyeConfig;
  matter: MatterConfig;
  telegram: TelegramConfig | undefined;
  pollIntervalMs: number;
  logLevel: LogLevel;
}

const logLevels: readonly LogLevel[] = ['INFO', 'WARN', 'ERROR'];
const isLogLevel = (value: string): value is LogLevel => (logLevels as readonly string[]).includes(value);

export function readConfig(env: Record<string, string | undefined>): Config {
  function required(name: string): string {
    const value = env[name];
    if (!value?.trim()) throw new ConfigError(`${name} is required`);
    return value;
  }

  function list(name: string): string[] {
    const values = required(name).split(',').map(value => value.trim());
    if (values.includes('') || new Set(values).size !== values.length) {
      throw new ConfigError(`${name} must contain unique, nonempty values`);
    }
    return values;
  }

  function seconds(name: string): number {
    const value = Number(required(name));
    if (!Number.isSafeInteger(value) || value < 1 || value * 1000 > 2 ** 31 - 1) {
      throw new ConfigError(`${name} must be a positive integer within the timer range`);
    }
    return value;
  }

  function volts(name: string): number {
    const value = Number(required(name));
    if (!Number.isFinite(value) || value < 0) {
      throw new ConfigError(`${name} must be a finite, nonnegative voltage`);
    }
    return value;
  }

  const url = URL.parse(required('DEYE_API_URL'));
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/'
      || url.search || url.hash) {
    throw new ConfigError('DEYE_API_URL must be an HTTPS origin');
  }

  const offMax = volts('GRID_OFF_MAX_VOLTS');
  const onMin = volts('GRID_ON_MIN_VOLTS');
  if (offMax >= onMin) throw new ConfigError('GRID_OFF_MAX_VOLTS must be less than GRID_ON_MIN_VOLTS');

  function nodeId(value: string | undefined, name: string): bigint {
    if (!value || !/^[1-9]\d{0,19}$/.test(value)) throw new ConfigError(`${name} requires decimal Matter node IDs`);
    return BigInt(value);
  }

  const nodeIds = list('MATTER_NODE_IDS').map(value => nodeId(value, 'MATTER_NODE_IDS'));
  const ipv4Addresses = new Map<bigint, NetworkAddress>();
  if (env.MATTER_NODE_IPV4_ADDRESSES?.trim()) {
    for (const entry of list('MATTER_NODE_IPV4_ADDRESSES')) {
      const match = /^(\d+)=([^:]+):(\d+)$/.exec(entry);
      if (!match) throw new ConfigError('MATTER_NODE_IPV4_ADDRESSES entries must use node-id=IPv4:port');
      const [, idText, ip = '', portText] = match;
      const id = nodeId(idText, 'MATTER_NODE_IPV4_ADDRESSES');
      const port = Number(portText);
      if (!isIPv4(ip) || port < 1 || port > 65535 || !nodeIds.includes(id) || ipv4Addresses.has(id)) {
        throw new ConfigError('MATTER_NODE_IPV4_ADDRESSES requires valid addresses and unique configured node IDs');
      }
      ipv4Addresses.set(id, { ip, port, type: 'udp' });
    }
  }

  const nodeNames = new Map<bigint, string>();
  if (env.MATTER_NODE_NAMES?.trim()) {
    for (const entry of list('MATTER_NODE_NAMES')) {
      const separator = entry.indexOf('=');
      const id = nodeId(separator > 0 ? entry.slice(0, separator).trim() : undefined, 'MATTER_NODE_NAMES');
      const name = entry.slice(separator + 1).trim();
      if (!name || name.length > 64 || !nodeIds.includes(id) || nodeNames.has(id)) {
        throw new ConfigError('MATTER_NODE_NAMES requires node-id=name entries (up to 64 characters) for unique configured node IDs');
      }
      nodeNames.set(id, name);
    }
  }

  let pairing: MatterPairing | undefined;
  if (env.MATTER_PAIRING?.trim()) {
    const match = /^([^:]+):((?:\d{11}|\d{21})|MT:[0-9A-Z.-]+)$/.exec(env.MATTER_PAIRING.trim());
    if (!match) throw new ConfigError('MATTER_PAIRING must contain a node ID and a Matter setup code');
    const id = nodeId(match[1], 'MATTER_PAIRING');
    if (!nodeIds.includes(id)) throw new ConfigError('MATTER_PAIRING node ID must be in MATTER_NODE_IDS');
    pairing = { id, code: match[2] ?? '' };
  }

  const storagePath = required('MATTER_STORAGE_PATH');
  if (!isAbsolute(storagePath)) throw new ConfigError('MATTER_STORAGE_PATH must be an absolute path');
  const backupPath = env.MATTER_BACKUP_PATH?.trim();
  if (backupPath && !isAbsolute(backupPath)) throw new ConfigError('MATTER_BACKUP_PATH must be an absolute path');
  let telegram: TelegramConfig | undefined;
  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const telegramChat = env.TELEGRAM_CHAT_ID?.trim();
  if (telegramToken || telegramChat) {
    if (!telegramToken || !/^\d+:[\w-]{30,}$/.test(telegramToken)) {
      throw new ConfigError('TELEGRAM_BOT_TOKEN must be a bot token from @BotFather when TELEGRAM_CHAT_ID is set');
    }
    if (!telegramChat || !/^(?:-?\d+|@[A-Za-z]\w{3,})$/.test(telegramChat)) {
      throw new ConfigError('TELEGRAM_CHAT_ID must be a numeric chat ID or an @channel username when TELEGRAM_BOT_TOKEN is set');
    }
    telegram = { token: telegramToken, chatId: telegramChat, timeoutMs: seconds('REQUEST_TIMEOUT_SECONDS') * 1000 };
  }

  const logLevel = required('LOG_LEVEL').trim().toUpperCase();
  if (!isLogLevel(logLevel)) throw new ConfigError('LOG_LEVEL must be INFO, WARN, or ERROR');

  return {
    deye: {
      apiUrl: url.origin,
      appId: required('DEYE_APP_ID'),
      appSecret: required('DEYE_APP_SECRET'),
      email: required('DEYE_EMAIL'),
      password: required('DEYE_PASSWORD'),
      deviceSn: required('DEYE_DEVICE_SN'),
      timeoutMs: seconds('REQUEST_TIMEOUT_SECONDS') * 1000,
      grid: { keys: list('DEYE_GRID_VOLTAGE_KEYS'), offMax, onMin, maxAge: seconds('TELEMETRY_MAX_AGE_SECONDS') },
    },
    matter: {
      nodeIds,
      nodeNames,
      ipv4Addresses,
      pairing,
      storagePath,
      backupPath,
      commissioningTimeout: seconds('MATTER_COMMISSIONING_TIMEOUT_SECONDS'),
      operationTimeoutMs: seconds('MATTER_OPERATION_TIMEOUT_SECONDS') * 1000,
      mdnsInterface: env.MATTER_MDNS_NETWORK_INTERFACE?.trim(),
    },
    telegram,
    pollIntervalMs: seconds('POLL_INTERVAL_SECONDS') * 1000,
    logLevel,
  };
}

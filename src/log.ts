import type { LogLevel } from './config.ts';

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

/** Local time (TZ) with its UTC offset, e.g. 2026-12-03 01:37:23 +02:00, so DST changes stay unambiguous. */
export function timestamp(date = new Date()): string {
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${local} ${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

export function createLogger(level: LogLevel): Logger {
  return {
    info: message => { if (level === 'INFO') console.info(timestamp(), 'INFO', message); },
    warn: message => { if (level !== 'ERROR') console.warn(timestamp(), 'WARN', message); },
  };
}

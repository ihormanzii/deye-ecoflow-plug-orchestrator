import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timestamp } from '../src/log.ts';

test('timestamps use local time with an explicit UTC offset', () => {
  const date = new Date('2026-12-03T00:37:23Z');
  const value = timestamp(date);
  assert.match(value, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}$/);
  const [day, time, offset] = value.split(' ');
  const sign = offset!.startsWith('-') ? -1 : 1;
  const [hours, minutes] = offset!.slice(1).split(':').map(Number);
  const local = Date.parse(`${day}T${time}Z`) - sign * (hours! * 60 + minutes!) * 60_000;
  assert.equal(local, date.getTime());
});

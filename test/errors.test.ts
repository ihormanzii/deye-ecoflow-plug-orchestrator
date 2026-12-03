import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeError, MatterError, ServiceError } from '../src/errors.ts';

test('logs our own messages but only the code or name of any other error', () => {
  assert.equal(describeError(new ServiceError('Deye telemetry request timed out')), 'Deye telemetry request timed out');
  assert.equal(describeError(new MatterError('no response within 15 s', { unreachable: true })), 'no response within 15 s');
  assert.equal(describeError(Object.assign(new Error('/secret/path'), { code: 'EACCES' })), 'EACCES');
  assert.equal(describeError(new TypeError('fetch failed for https://api.example/bot123:secret')), 'TypeError');
  for (const value of [undefined, null, 'text', 42]) assert.equal(describeError(value), 'Error');
});

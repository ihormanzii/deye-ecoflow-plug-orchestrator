import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Descriptor } from '@matter/main/clusters/descriptor';
import { OnOff } from '@matter/main/clusters/on-off';
import { OnOffPlugInUnitDevice } from '@matter/main/devices/on-off-plug-in-unit';
import { Status } from '@matter/main/types';
import { MatterController, MatterError } from '../src/matter.js';

const plugType = [{ deviceType: OnOffPlugInUnitDevice.deviceType, revision: 1 }];
const attr = (endpointId, clusterId, value) => ({ kind: 'attr-value', path: { endpointId, clusterId }, value });
const plugEndpoint = (endpointId, on) => [attr(endpointId, Descriptor.id, plugType), attr(endpointId, OnOff.id, on)];

function controller(report, { status = Status.Success, commissioned = true, timeoutMs = 1000 } = {}) {
  const calls = { reads: [], invokes: 0 };
  const peer = {
    lifecycle: { isCommissioned: commissioned },
    interaction: {
      read: request => { calls.reads.push(request); return typeof report === 'function' ? report(request) : [report]; },
      invoke: () => { calls.invokes++; return [[{ kind: 'cmd-status', status }]]; },
    },
  };
  const node = { peers: { get: address => (address === 7n ? peer : undefined) } };
  const fabric = { addressOf: id => id };
  return { matter: new MatterController(node, fabric, { operationTimeoutMs: timeoutMs }), calls };
}

test('reads the live relay state and sends nothing when it already matches', async () => {
  // The root endpoint and a non-plug endpoint are ignored.
  const { matter, calls } = controller([attr(0, OnOff.id, false), attr(2, OnOff.id, false), ...plugEndpoint(1, true)]);
  assert.equal(await matter.syncPlug(7n, true), false);
  assert.equal(calls.invokes, 0);
  assert.equal(calls.reads[0].includeKnownVersions, true);
});

test('switches the plug endpoint when its state differs and the command is acknowledged', async () => {
  const { matter, calls } = controller(plugEndpoint(1, true));
  assert.equal(await matter.syncPlug(7n, false), true);
  assert.equal(calls.invokes, 1);
});

test('refuses ambiguous, unreadable, unacknowledged or uncommissioned plugs', async () => {
  const cases = [
    controller([...plugEndpoint(1, true), ...plugEndpoint(2, true)]),
    controller([attr(1, Descriptor.id, plugType)]),
    controller(plugEndpoint(1, true), { status: Status.Failure }),
    controller(plugEndpoint(1, true), { commissioned: false }),
  ];
  for (const { matter } of cases) await assert.rejects(matter.syncPlug(7n, false), MatterError);
  assert.deepEqual(cases.map(({ calls }) => calls.invokes), [0, 0, 1, 0]);
});

test('reports a plug that does not answer within the deadline as unreachable', async () => {
  // Like matter.js, the fake read rejects with its own error class once the abort signal fires.
  const silent = ({ abort }) => (async function* () {
    await new Promise((resolve, reject) => abort.addEventListener('abort', () => reject(new Error('Operation aborted'))));
    yield [];
  })();
  const { matter } = controller(silent, { timeoutMs: 20 });
  await assert.rejects(matter.syncPlug(7n, true),
    error => error instanceof MatterError && error.unreachable && error.message === 'no response within 0.02 s');
});

test('a shutdown abort is not reported as an unreachable plug', async () => {
  const shutdown = new AbortController();
  const silent = ({ abort }) => (async function* () {
    shutdown.abort();
    abort.throwIfAborted();
    yield [];
  })();
  const { matter } = controller(silent);
  await assert.rejects(matter.syncPlug(7n, true, shutdown.signal), error => !(error instanceof MatterError));
});

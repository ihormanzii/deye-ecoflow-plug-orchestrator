import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerNode } from '@matter/main';
import { type Fabric, type OperationalAddress, PeerSet, PeerUnreachableError } from '@matter/main/protocol';
import { Descriptor } from '@matter/main/clusters/descriptor';
import { OnOff } from '@matter/main/clusters/on-off';
import { OnOffPlugInUnitDevice } from '@matter/main/devices/on-off-plug-in-unit';
import { Status } from '@matter/main/types';
import type { MatterConfig } from '../src/config.ts';
import { MatterError } from '../src/errors.ts';
import { MatterController } from '../src/matter.ts';

interface Report { kind: string; path: { endpointId: number; clusterId: number }; value: unknown }
type ReadRequest = { abort: AbortSignal; includeKnownVersions?: boolean };
type Reply = Report[] | ((request: ReadRequest) => AsyncIterable<Report[]>);

const plugType = [{ deviceType: OnOffPlugInUnitDevice.deviceType, revision: 1 }];
const attr = (endpointId: number, clusterId: number, value: unknown): Report => ({ kind: 'attr-value', path: { endpointId, clusterId }, value });
const plugEndpoint = (endpointId: number, on: boolean) => [attr(endpointId, Descriptor.id, plugType), attr(endpointId, OnOff.id, on)];

function controller(report: Reply, options: { status?: Status; commissioned?: boolean; timeoutMs?: number;
  ipv4Addresses?: MatterConfig['ipv4Addresses'] } = {}) {
  const { status = Status.Success, commissioned = true, timeoutMs = 1000, ipv4Addresses = new Map() } = options;
  const calls = { reads: [] as ReadRequest[], invokes: 0, disconnects: [] as Error[] };
  const connection = {
    hasSession: false,
    descriptor: { operationalAddress: undefined as OperationalAddress | undefined },
    disconnect: async (reason: Error) => {
      calls.disconnects.push(reason);
      connection.hasSession = false;
    },
  };
  const peer = {
    lifecycle: { isCommissioned: commissioned },
    env: { get: (key: typeof PeerSet) => {
      assert.equal(key, PeerSet);
      return { for: (address: bigint) => { assert.equal(address, 7n); return connection; } };
    } },
    interaction: {
      read: (request: ReadRequest) => { calls.reads.push(request); return typeof report === 'function' ? report(request) : [report]; },
      invoke: () => { calls.invokes++; return [[{ kind: 'cmd-status', status }]]; },
    },
  };
  // Only the members syncPlug touches are faked, so the fakes are cast to the real matter.js types.
  const node = { peers: { get: (address: bigint) => (address === 7n ? peer : undefined) } } as unknown as ServerNode;
  const fabric = { addressOf: (id: bigint) => id } as unknown as Fabric;
  const config = { operationTimeoutMs: timeoutMs, ipv4Addresses } as MatterConfig;
  return { matter: new MatterController(node, fabric, config), calls, connection };
}

test('reads the live relay state and sends nothing when it already matches', async () => {
  // The root endpoint and a non-plug endpoint are ignored.
  const { matter, calls } = controller([attr(0, OnOff.id, false), attr(2, OnOff.id, false), ...plugEndpoint(1, true)]);
  assert.equal(await matter.syncPlug(7n, true), false);
  assert.equal(calls.invokes, 0);
  assert.equal(calls.reads[0]?.includeKnownVersions, true);
});

test('reads a plug without switching it, UNKNOWN for an ambiguous answer', async () => {
  for (const on of [true, false]) {
    const { matter, calls } = controller(plugEndpoint(1, on));
    assert.equal(await matter.readPlug(7n), on);
    assert.equal(calls.invokes, 0);
  }
  assert.equal(await controller([...plugEndpoint(1, true), ...plugEndpoint(2, true)]).matter.readPlug(7n), undefined);
  await assert.rejects(controller(plugEndpoint(1, true), { commissioned: false }).matter.readPlug(7n), MatterError);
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
  assert.ok(cases.every(({ calls }) => calls.disconnects.length === 0));
});

test('reports a plug that does not answer within the deadline as unreachable', async () => {
  // Like matter.js, the fake read rejects with its own error class once the abort signal fires.
  const silent = ({ abort }: ReadRequest) => (async function* () {
    await new Promise((_resolve, reject) => abort.addEventListener('abort', () => reject(new Error('Operation aborted'))));
    yield [];
  })();
  const { matter, calls } = controller(silent, { timeoutMs: 20 });
  await assert.rejects(matter.syncPlug(7n, true),
    error => error instanceof MatterError && error.unreachable && error.message === 'no response within 0.02 s');
  assert.equal(calls.disconnects.length, 1);
});

test('drops a stale connection and uses the configured IP on the next poll', async () => {
  const configuredAddress = { ip: '192.0.2.10', port: 5540, type: 'udp' } as const;
  let online = false;
  const { matter, calls, connection } = controller(async function* () {
    if (!online || connection.hasSession) throw new PeerUnreachableError(0);
    assert.deepEqual(connection.descriptor.operationalAddress, configuredAddress);
    yield plugEndpoint(1, false);
  }, { ipv4Addresses: new Map([[7n, configuredAddress]]) });

  connection.hasSession = true;
  connection.descriptor.operationalAddress = { ...configuredAddress, ip: '192.0.2.11' };
  await assert.rejects(matter.syncPlug(7n, true), PeerUnreachableError);
  assert.equal(calls.invokes, 0);
  assert.equal(calls.disconnects.length, 1);

  online = true;
  assert.equal(await matter.syncPlug(7n, true), true);
  assert.equal(calls.invokes, 1);
  assert.equal(calls.disconnects.length, 1);
});

test('a shutdown abort is not reported as an unreachable plug', async () => {
  const shutdown = new AbortController();
  const silent = ({ abort }: ReadRequest) => (async function* () {
    shutdown.abort();
    abort.throwIfAborted();
    yield [];
  })();
  const { matter, calls } = controller(silent);
  await assert.rejects(matter.syncPlug(7n, true, shutdown.signal), error => !(error instanceof MatterError));
  assert.equal(calls.disconnects.length, 0);
});

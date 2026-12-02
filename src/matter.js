import { mkdir } from 'node:fs/promises';
import { ControllerBehavior, Environment, Logger, NodeId, Seconds, ServerNode } from '@matter/main';
import { Descriptor } from '@matter/main/clusters/descriptor';
import { OnOff } from '@matter/main/clusters/on-off';
import { OnOffPlugInUnitDevice } from '@matter/main/devices/on-off-plug-in-unit';
import { FabricAuthority, Invoke, PeerSet, Read } from '@matter/main/protocol';
import { ManualPairingCodeCodec, QrPairingCodeCodec, Status } from '@matter/main/types';
import { ConfigError } from './config.js';

const fabricLabel = 'Deye EcoFlow Orchestrator';

export class MatterError extends Error {
  name = 'MatterError';

  // unreachable: the plug did not respond, as opposed to responding with something unusable.
  constructor(message, { unreachable = false } = {}) {
    super(message);
    this.unreachable = unreachable;
  }
}

export class MatterController {
  static async open(config) {
    if (!config.nodeIds.every(NodeId.isOperationalNodeId)) {
      throw new ConfigError('MATTER_NODE_IDS must be valid operational Matter node IDs');
    }

    // Keep library diagnostics out of the service log, including failures during setup-code handling.
    Logger.destinations.default.write = () => {};
    await mkdir(config.storagePath, { recursive: true, mode: 0o700 });
    const environment = Environment.default;
    environment.vars.set('storage.path', config.storagePath);
    environment.vars.set('runtime.signals', false);
    if (config.mdnsInterface) environment.vars.set('mdns.networkInterface', config.mdnsInterface);

    const node = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
      environment,
      id: 'controller',
      commissioning: { enabled: false },
      controller: { adminFabricLabel: fabricLabel, ble: false },
      network: { ble: false, autoStartCommissionedPeers: false },
      subscriptions: { persistenceEnabled: false },
    });
    try {
      const authority = await node.env.load(FabricAuthority);
      const fabric = await authority.defaultFabric({ adminFabricLabel: fabricLabel });
      await node.start();
      for (const [id, networkAddress] of config.ipv4Addresses ?? []) {
        const address = fabric.addressOf(id);
        const peer = node.peers.get(address);
        if (peer?.lifecycle.isCommissioned) {
          peer.env.get(PeerSet).for(address).descriptor.operationalAddress = networkAddress;
        }
      }
      return new MatterController(node, fabric, config);
    } catch (error) {
      await node.close();
      throw error;
    }
  }

  constructor(node, fabric, config) {
    this.node = node;
    this.fabric = fabric;
    this.config = config;
  }

  #peer(id) {
    return this.node.peers.get(this.fabric.addressOf(id));
  }

  async commission({ id, code }, signal) {
    if (this.#peer(id)?.lifecycle.isCommissioned) return false;
    let credentials;
    try {
      if (code.startsWith('MT:')) {
        const payloads = QrPairingCodeCodec.decode(code);
        if (payloads.length !== 1) throw new Error();
        const { passcode, discriminator, vendorId, productId } = payloads[0];
        credentials = { passcode, discriminator, vendorId: vendorId || undefined, productId: productId || undefined };
      } else {
        credentials = ManualPairingCodeCodec.decode(code);
      }
    } catch {
      throw new MatterError('invalid Matter setup code');
    }

    await this.node.peers.commission({
      ...credentials,
      nodeId: id,
      fabric: this.fabric,
      discoveryCapabilities: { onIpNetwork: true, ble: false },
      autoSubscribe: false,
      onAttestationFailure: findings => findings.every(finding => finding.level !== 'error'),
      timeout: Seconds(this.config.commissioningTimeout),
      abort: signal,
    });
    return true;
  }

  async syncPlug(id, desired, signal) {
    const peer = this.#peer(id);
    if (!peer?.lifecycle.isCommissioned) {
      throw new MatterError('node is not commissioned in this store. Pair it or import the saved Matter data');
    }

    const deadline = AbortSignal.timeout(this.config.operationTimeoutMs);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      return await this.#sync(peer, desired, abort);
    } catch (error) {
      if (deadline.aborted && !signal?.aborted && !(error instanceof MatterError)) {
        throw new MatterError(`no response within ${this.config.operationTimeoutMs / 1000} s`, { unreachable: true });
      }
      throw error;
    }
  }

  async #sync(peer, desired, abort) {
    const request = Read(
      Read.Attribute({ cluster: Descriptor, attributes: 'deviceTypeList' }),
      Read.Attribute({ cluster: OnOff, attributes: 'onOff' }),
    );
    const plugEndpoints = new Set();
    const states = new Map();
    for await (const chunk of peer.interaction.read({ ...request, includeKnownVersions: true, abort })) {
      for await (const { kind, path, value } of chunk) {
        if (kind !== 'attr-value' || path.endpointId === 0) continue;
        if (path.clusterId === Descriptor.id && Array.isArray(value)
            && value.some(type => type.deviceType === OnOffPlugInUnitDevice.deviceType)) {
          plugEndpoints.add(path.endpointId);
        }
        if (path.clusterId === OnOff.id && typeof value === 'boolean') states.set(path.endpointId, value);
      }
    }
    const endpoints = [...plugEndpoints];
    if (endpoints.length !== 1 || !states.has(endpoints[0])) {
      throw new MatterError('could not read an unambiguous On/Off plug endpoint');
    }
    const [endpoint] = endpoints;
    if (states.get(endpoint) === desired) return false;

    abort.throwIfAborted();
    const command = Invoke({ commands: [{ endpoint, cluster: OnOff, command: desired ? 'on' : 'off' }] });
    let acknowledged = false;
    for await (const chunk of peer.interaction.invoke({ ...command, abort })) {
      for await (const response of chunk) {
        if (response.kind === 'cmd-status' && response.status === Status.Success) acknowledged = true;
      }
    }
    if (!acknowledged) throw new MatterError('On/Off command was not acknowledged');
    return true;
  }

  async close() {
    await this.node.close();
  }
}

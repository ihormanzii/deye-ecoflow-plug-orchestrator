import { mkdir } from 'node:fs/promises';
import { type ClientNode, ControllerBehavior, Environment, Logger, NodeId, Seconds, ServerNode } from '@matter/main';
import { Descriptor } from '@matter/main/clusters/descriptor';
import { OnOff } from '@matter/main/clusters/on-off';
import { OnOffPlugInUnitDevice } from '@matter/main/devices/on-off-plug-in-unit';
import { type ClientInvoke, type ClientRead, type Fabric, FabricAuthority, Invoke, PeerSet, Read } from '@matter/main/protocol';
import { type EndpointNumber, ManualPairingCodeCodec, QrPairingCodeCodec, Status, VendorId } from '@matter/main/types';
import { ConfigError, type MatterConfig, type MatterPairing } from './config.ts';
import { MatterError } from './errors.ts';
import { withDeadline } from './requests.ts';

const fabricLabel = 'Deye EcoFlow Orchestrator';

/** What a decoded setup code contributes to commissioning. */
interface SetupCredentials {
  passcode: number;
  discriminator?: number;
  shortDiscriminator?: number;
  vendorId?: VendorId;
  productId?: number;
}

export class MatterController {
  static async open(config: MatterConfig): Promise<MatterController> {
    if (!config.nodeIds.every(id => NodeId.isOperationalNodeId(NodeId(id)))) {
      throw new ConfigError('MATTER_NODE_IDS must be valid operational Matter node IDs');
    }

    // Keep library diagnostics out of the service log, including failures during setup-code handling.
    const destination = Logger.destinations.default;
    if (destination) destination.write = () => {};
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
      for (const [id, networkAddress] of config.ipv4Addresses) {
        const address = fabric.addressOf(NodeId(id));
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

  readonly node: ServerNode;
  readonly fabric: Fabric;
  readonly config: MatterConfig;

  constructor(node: ServerNode, fabric: Fabric, config: MatterConfig) {
    this.node = node;
    this.fabric = fabric;
    this.config = config;
  }

  #peer(id: bigint): ClientNode | undefined {
    return this.node.peers.get(this.fabric.addressOf(NodeId(id)));
  }

  async commission({ id, code }: MatterPairing, signal?: AbortSignal): Promise<boolean> {
    if (this.#peer(id)?.lifecycle.isCommissioned) return false;
    let credentials: SetupCredentials;
    try {
      if (code.startsWith('MT:')) {
        const payloads = QrPairingCodeCodec.decode(code);
        const [payload] = payloads;
        if (payloads.length !== 1 || !payload) throw new Error();
        const { passcode, discriminator, vendorId, productId } = payload;
        credentials = { passcode, discriminator, vendorId: vendorId ? VendorId(vendorId) : undefined, productId: productId || undefined };
      } else {
        credentials = ManualPairingCodeCodec.decode(code);
      }
    } catch {
      throw new MatterError('invalid Matter setup code');
    }

    await this.node.peers.commission({
      ...credentials,
      nodeId: NodeId(id),
      fabric: this.fabric,
      discoveryCapabilities: { onIpNetwork: true, ble: false },
      autoSubscribe: false,
      onAttestationFailure: findings => findings.every(finding => finding.level !== 'error'),
      timeout: Seconds(this.config.commissioningTimeout),
      abort: signal,
    });
    return true;
  }

  /**
   * Reads the relay without changing it: true for on, false for off, undefined when the plug answered without an
   * unambiguous On/Off plug endpoint.
   */
  async readPlug(id: bigint, signal?: AbortSignal): Promise<boolean | undefined> {
    return this.#withPlug(id, signal, async (peer, abort) => (await this.#readState(peer, abort))?.on);
  }

  async syncPlug(id: bigint, desired: boolean, signal?: AbortSignal): Promise<boolean> {
    return this.#withPlug(id, signal, (peer, abort) => this.#sync(peer, desired, abort));
  }

  /** Runs an operation on a commissioned plug within the operation deadline. */
  async #withPlug<T>(id: bigint, signal: AbortSignal | undefined,
    operation: (peer: ClientNode, abort: AbortSignal) => Promise<T>): Promise<T> {
    const peer = this.#peer(id);
    if (!peer?.lifecycle.isCommissioned) {
      throw new MatterError('node is not commissioned in this store. Pair it or import the saved Matter data');
    }

    const { deadline, signal: abort } = withDeadline(this.config.operationTimeoutMs, signal);
    try {
      return await operation(peer, abort);
    } catch (error) {
      if (deadline.aborted && !signal?.aborted && !(error instanceof MatterError)) {
        throw new MatterError(`no response within ${this.config.operationTimeoutMs / 1000} s`, { unreachable: true });
      }
      throw error;
    }
  }

  async #readState(peer: ClientNode, abort: AbortSignal): Promise<{ endpoint: EndpointNumber; on: boolean } | undefined> {
    const request = Read(
      Read.Attribute({ cluster: Descriptor, attributes: 'deviceTypeList' }),
      Read.Attribute({ cluster: OnOff, attributes: 'onOff' }),
    );
    const plugEndpoints = new Set<EndpointNumber>();
    const states = new Map<EndpointNumber, boolean>();
    // peer.interaction is declared generically, but a ClientNode serves client requests, which carry these options.
    const read: ClientRead = { ...request, includeKnownVersions: true, abort };
    for await (const chunk of peer.interaction.read(read)) {
      for await (const report of chunk) {
        if (report.kind !== 'attr-value' || report.path.endpointId === 0) continue;
        const { path, value } = report;
        if (path.clusterId === Descriptor.id && Array.isArray(value)
            && value.some((type: { deviceType?: number }) => type.deviceType === OnOffPlugInUnitDevice.deviceType)) {
          plugEndpoints.add(path.endpointId);
        }
        if (path.clusterId === OnOff.id && typeof value === 'boolean') states.set(path.endpointId, value);
      }
    }
    const endpoints = [...plugEndpoints];
    const [endpoint] = endpoints;
    const on = endpoint === undefined ? undefined : states.get(endpoint);
    return endpoints.length === 1 && endpoint !== undefined && on !== undefined ? { endpoint, on } : undefined;
  }

  async #sync(peer: ClientNode, desired: boolean, abort: AbortSignal): Promise<boolean> {
    const state = await this.#readState(peer, abort);
    if (!state) throw new MatterError('could not read an unambiguous On/Off plug endpoint');
    const { endpoint, on } = state;
    if (on === desired) return false;

    abort.throwIfAborted();
    const command: ClientInvoke = {
      ...Invoke({ commands: [{ endpoint, cluster: OnOff, command: desired ? 'on' : 'off' }] }),
      abort,
    };
    let acknowledged = false;
    for await (const chunk of peer.interaction.invoke(command)) {
      for await (const response of chunk) {
        if (response.kind === 'cmd-status' && response.status === Status.Success) acknowledged = true;
      }
    }
    if (!acknowledged) throw new MatterError('On/Off command was not acknowledged');
    return true;
  }

  async close(): Promise<void> {
    await this.node.close();
  }
}

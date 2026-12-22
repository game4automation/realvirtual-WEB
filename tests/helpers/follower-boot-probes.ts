// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene } from 'three';
import { InterfaceManager } from '../../src/interfaces/interface-manager';
import type { BaseIndustrialInterface } from '../../src/interfaces/base-industrial-interface';
import { INTERFACE_DEFAULTS } from '../../src/interfaces/interface-settings-store';
import { WebSocketRealtimeInterface, type TransportPort } from '../../src/interfaces/websocket-realtime-interface';
import type { TransportOutboundMessage } from '../../src/interfaces/signal-transport-core';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { followerWriteGate, isFollowerBoot } from '../../src/core/engine/rv-follower-flag';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { RVLogicEngine } from '../../src/core/engine/rv-logic-engine';
import { RVDelay, RVSerialContainer, RVSetSignalFloat } from '../../src/core/engine/rv-logic-step';
import { RVDrivesPlayback } from '../../src/core/engine/rv-drives-playback';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { RVSource } from '../../src/core/engine/rv-source';
import { RVFmu } from '../../src/core/engine/rv-fmu';
import { RVScriptHost } from '../../src/core/engine/rv-script-host';
import { applySchema, type ComponentContext } from '../../src/core/engine/rv-component-registry';
import { binaryResources } from '../../src/core/engine/rv-binary-resources';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { SimulationController } from '../../src/core/viewer/rv-viewer-simulation';
import { BehaviorManager } from '../../src/core/behaviors';
import type { BindContextHost } from '../../src/core/behavior-runtime';
import type { SignalBindingManager } from '../../src/core/engine/rv-signal-binding-manager';
import type { LoadResult } from '../../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../../src/core/rv-viewer';
import { StatsRegistry } from '../../src/core/stats/rv-stats-registry';
import type { PluginContext } from '../../src/core/rv-plugin-context';
import { ConnectPlugin } from '../../src/plugins/connect-plugin';
import { FmuProvisioningPlugin } from '../../src/plugins/fmu-provisioning-plugin';
import { FleetPlugin } from '../../src/plugins/fleet-plugin';
import { WebComponentPlugin } from '../../src/plugins/web-component-plugin';
import { DiagnosticsStreamer, resetDiagnosticsConnectOriginForTests } from '../../src/core/diagnostics/rv-diagnostics-streamer';
import { DESRunner } from '../../src/plugins/des/des-runner';
import { defineMaterialFlow } from '../../src/core/material-flow/define-material-flow';
import { testAddressRegistry } from './test-address-registry';
import * as connectState from '../../src/core/hmi/connect-state';
import type { ConnectFmuApi, ConnectFmuPackage } from '../../src/core/hmi/connect-fmu';
import { adoptConnectDocumentLease, configureDocumentLease, getConnectLease,
  resetConnectDocumentLease, setConnectLeaseTransport, transitionConnectDocument,
  type ConnectLeaseResult } from '../../src/core/hmi/connect-document-lease';
import { acquireConnectWriteSeat, configureConnectWriteSeat, getConnectWriteSeat,
  resetConnectWriteSeat, setConnectSeatTransport, type ConnectWriteSeatResult,
} from '../../src/core/hmi/connect-write-seat';

export interface BootProbe {
  site: string;
  start(): void | Promise<void>;
  observe(): boolean;
}

const desProbe = defineMaterialFlow({ type: 'FollowerBootDESProbe', kind: 'station',
  schema: {}, continuous: {}, des: {}, setup(self) { self.signals.set('/DES', 1); },
});

/** Optional sibling path probe: this helper has no dependency on Private modules. */
export function scanFollowerBootSubsystems() {
  const ids = new Set<string>();
  const scan = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) scan(path);
      else if (/\.tsx?$/.test(entry.name)) {
        for (const match of readFileSync(path, 'utf8').matchAll(/\b(?:bootSkips|bootSubsystem)\s*\(\s*['"]([^'"]+)['"]/g)) {
          ids.add(match[1]);
        }
      }
    }
  };
  scan(resolve(__dirname, '../../src'));
  const privateSource = resolve(__dirname, '../../../realvirtual-WebViewer-Private~/src');
  const hasPrivate = existsSync(privateSource);
  if (hasPrivate) scan(privateSource);
  return { ids: [...ids].sort(), hasPrivate };
}

/** Real start sites with renderer-free hosts and fake industrial/network boundaries. */
export function followerBootProbes() {
  const store = new SignalStore(), registry = new NodeRegistry(), root = new Scene();
  const subscriptions = vi.spyOn(store, 'subscribe');
  if (isFollowerBoot()) store.setWriteGate(followerWriteGate);
  store.register('Logic', 'Logic', 0, 'PLCOutputFloat');
  store.register('Behavior', 'Behavior', 0, 'PLCOutputFloat');
  store.register('Interface', 'Interface', 0, 'PLCOutputFloat');
  store.register('Stream', 'Stream', 0, 'PLCOutputFloat');
  store.register('DES', 'DES', 0, 'PLCOutputFloat');
  for (const name of ['ScriptStarted', 'ScriptCallbacks', 'ScriptTicks']) store.register(name, name, 0, 'PLCOutputInt');
  store.register('ScriptTrigger', 'ScriptTrigger', false, 'PLCOutputBool');
  store.register('Flow.Run', 'Conveyor/Flow.Run', false, 'PLCOutputBool');
  store.register('PLC.Run', '__iface__/PLC.Run', true, 'PLCOutputBool');
  store.registerSignalProvider({ interfaceId: 'plc', signal: 'PLC.Run' }, true);
  const conveyor = new Object3D(); conveyor.name = 'Conveyor';
  conveyor.userData.realvirtual = { Conveyor: {} }; root.add(conveyor);
  registry.registerNode('Conveyor', conveyor);
  const driveNode = new Object3D(); driveNode.name = 'Drive'; root.add(driveNode);
  const drive = new RVDrive(driveNode);
  registry.registerNode('Drive', driveNode); registry.register('Drive', 'Drive', drive);
  const scriptNode = new Object3D(); scriptNode.name = 'Script'; root.add(scriptNode);
  scriptNode.userData.realvirtual = { WebComponent: { Active: true, Code: `function setup(self) {
    self.signal('ScriptStarted').set(1);
    self.signal('ScriptTrigger').on(function () { self.signal('ScriptCallbacks').set(1); });
    return { continuous: { fixedUpdate: function () {
      self.signal('ScriptTicks').set(self.signal('ScriptTicks').num + 1);
      self.signal('ScriptTrigger').set(true);
    } } };
  }` } };
  registry.registerNode('Script', scriptNode);
  const logic = new RVLogicEngine();
  logic.roots.push(new RVSerialContainer([
    new RVSetSignalFloat('Logic', 1, store), new RVDelay(1000),
  ]));
  const playback = new RVDrivesPlayback({ fixedDeltaTime: 1 / 60, numberFrames: 2,
    driveCount: 1, drives: [{ id: 0, path: 'Drive' }], positions: [2, 4] }, registry);
  const tm = new RVTransportManager(); tm.scene = root;
  const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
  const sourceNode = new Mesh(geometry, material); sourceNode.name = 'Source'; root.add(sourceNode);
  const source = new RVSource(sourceNode);
  source.sourceIsTemplate = true; source.spawnParent = root;
  source.spawnInterval = .01; source.spawnMode = 'Interval'; source.setTemplate(sourceNode);
  tm.sources.push(source);

  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const on = (event: string, cb: (...args: unknown[]) => void) => {
    let set = listeners.get(event); if (!set) listeners.set(event, set = new Set());
    set.add(cb); return () => { set.delete(cb); };
  };
  const emit = (event: string, ...args: unknown[]) => {
    for (const cb of listeners.get(event) ?? []) cb(...args);
  };
  const host = {
    signalStore: store, registry, scene: root, drives: [drive], transportManager: tm,
    logicEngine: logic, playback, connectionState: 'Disconnected',
    _plannerSignalLinking: true, _loadTrust: { trusted: true },
    loadTrust: { trusted: true }, modelProvenance: { trusted: true },
    signalBindingManager: null as SignalBindingManager | null,
    _attachMainLogic: () => {}, on, emit, stats: new StatsRegistry(),
    contextMenu: { register() {}, unregister() {} }, getPlugin: (id: string) => id === 'connect' ? connect : null,
  };
  const viewer = host as unknown as RVViewer;
  const simulation = new SimulationController(viewer);
  const loaded = { root, registry, signalStore: store, drives: [drive], transportManager: tm,
    playback, replayRecordings: [], recorderSettings: { playOnStart: true },
    byteOrigin: { originClass: 'local-input', sourceUrl: null },
  } as unknown as LoadResult;
  // These three boot guards live in one production load method; execute that method once.
  let attached = false;
  const attach = () => { if (!attached) { attached = true; simulation._attachLogicSystems(loaded); } };

  let activeCount = 0;
  const interfaceWriter = store.createWriter('interface:boot-probe', 'interface');
  const adapter = {
    id: 'boot-probe', connect: async () => { activeCount++; },
    disconnect: () => { activeCount = 0; },
    onFixedUpdatePre: () => interfaceWriter.set('Interface', 1),
  } as unknown as BaseIndustrialInterface;
  const interfaces = new InterfaceManager(); interfaces.register(adapter);
  interfaces.init(viewer);

  // Keep the actual WS facade/CONNECT plugin. The port answers locally and feeds its real buffer.
  const ports: Array<(message: TransportOutboundMessage) => void> = [];
  const wireRequests: string[] = [];
  vi.spyOn(WebSocketRealtimeInterface.prototype as unknown as { createPort(): TransportPort }, 'createPort')
    .mockImplementation(() => {
      let receive: (message: TransportOutboundMessage) => void = () => {};
      let leaseId: string | null = null, readable = true;
      return {
        onMessage(cb) {
          receive = cb;
          // Like SignalTransport, admit the model's values and stamp the current lease before posting a delta.
          ports.push(message => {
            if (message.type !== 'delta') receive(message);
            else if (readable) receive({ ...message, ...(leaseId ? { leaseId } : {}) });
          });
        },
        terminate() { readable = false; },
        postMessage(message) {
          wireRequests.push(message.type);
          if (message.type === 'model_gate') { leaseId = message.leaseId; readable = message.read ?? message.allowed; }
          if (message.type === 'lease_request') void leaseRequest().then(result => {
            receive({ ...result, requestId: String(message.request.requestId) });
          });
          if (message.type === 'connect') receive({ type: 'open' });
          if (message.type === 'discover') receive({ type: 'import_answer', signals: {}, signalTypes: {} });
        },
      };
    });
  const snapshot = connectState.getConnectSnapshot();
  vi.spyOn(connectState, 'getConnectSnapshot').mockImplementation(() => ({
    ...snapshot, state: 'connected', serverUrl: 'http://localhost:9999',
  }));
  const connect = new ConnectPlugin();
  const fmuGatewayListeners = new Set<() => void>();
  const sha = 'b'.repeat(64), resourceOwner = 'follower-boot-fmu';
  binaryResources.put(sha, new Uint8Array([1, 2, 3]), resourceOwner);
  const fmuNode = new Object3D(); fmuNode.name = 'FmuProbe'; root.add(fmuNode);
  const fmuData = { StepSize: .02, Tolerance: 1e-5, AllowViewerToFmu: true,
    FmuEmbed: { fileName: 'Probe.fmu', sha256: sha, guid: '{probe}', modelName: 'Probe',
      fmiVersion: '2.0', byteLength: 3, bufferView: 0 },
    FmuVariables: [{ name: 'y', valueReference: 1, causality: 'output', variability: 'continuous', type: 'Real' }],
  };
  fmuNode.userData.realvirtual = { Fmu: fmuData }; registry.registerNode('FmuProbe', fmuNode);
  const fmuComponent = new RVFmu(fmuNode);
  applySchema(fmuComponent as unknown as Record<string, unknown>, RVFmu.schema, fmuData);
  fmuComponent.init({ registry, signalStore: store, scene: root } as ComponentContext);
  const pkg: ConnectFmuPackage = { sha256: sha, trusted: true, refCount: 0,
    meta: { modelName: 'Probe', guid: '{probe}', fmiVersion: '2.0', byteLength: 3 },
    variables: [{ ...fmuData.FmuVariables[0], supported: true, wireType: 'PLCOutputFloat',
      dataType: 'Real', direction: 'output' }],
  };
  const fmuApi = {
    getPackage: vi.fn(async () => pkg), uploadPackage: vi.fn(async () => pkg),
    trust: vi.fn(async () => {}), revokeTrust: vi.fn(async () => {}),
    createInstance: vi.fn(async () => ({ interfaceId: 'fmu-probe', leaseId: 'fmu-lease', created: true })),
    renewLease: vi.fn(async () => ({ leaseId: 'fmu-lease', interfaceId: 'fmu-probe' })),
    releaseLease: vi.fn(async () => {}), fetchWorkerStatuses: vi.fn(async () => ({})),
  } satisfies ConnectFmuApi;
  const fmu = new FmuProvisioningPlugin({ api: fmuApi, gatewayUrl: () => 'http://localhost:9999',
    documentId: () => resourceOwner,
    subscribeGateway(cb) { fmuGatewayListeners.add(cb); return () => { fmuGatewayListeners.delete(cb); }; },
  });
  const behaviors = new BehaviorManager();
  let behaviorCalls = 0, behaviorBinds = 0;
  behaviors.register('boot-probe', { models: ['*'], bind(rv) {
    behaviorBinds++;
    rv.onFixedUpdate(() => { behaviorCalls++; rv.signals.set('Behavior', 1); });
  } });
  let detachBehavior = () => {};
  const createScriptHost = vi.fn(() => RVScriptHost.create());
  const scripts = new WebComponentPlugin({ allowScripts: true, callDeadlineMs: 200, createHost: createScriptHost });
  let scriptControllers = 0;
  const scriptContext = { setUntrustedScriptsRunning() {}, registerScriptLiveController() {
    scriptControllers++; return () => { scriptControllers--; };
  } } as unknown as PluginContext;
  const des = new DESRunner({ subMode: 'animated' });
  const desRoot = new Scene(), desNode = new Object3D(); desNode.name = 'DesProbe';
  desNode.userData.realvirtual = { [desProbe.type]: {} }; desRoot.add(desNode);
  const desHost: BindContextHost = { ...host, desAddresses: testAddressRegistry(desRoot) };

  const document = { projectId: 'project', documentId: 'document' };
  const leaseRequest = vi.fn(async (): Promise<ConnectLeaseResult> => ({
    type: 'lease_result', requestId: 'lease', ok: true, leaseId: 'lease', webDocument: document,
  }));
  const seatRequest = vi.fn(async (): Promise<ConnectWriteSeatResult> => ({
    type: 'write_seat_takeover_result', requestId: 'seat', ok: true,
  }));
  resetConnectDocumentLease(); resetConnectWriteSeat();
  configureDocumentLease(true); configureConnectWriteSeat(); setConnectLeaseTransport(leaseRequest);
  const leaseBefore = getConnectLease(), seatBefore = getConnectWriteSeat();

  // The gateway door: a second ConnectPlugin against a healthy gateway. The snapshot above reports `connected`, so
  // the status poll asks /status, and the auto-connect asks /health - either request proves the gateway was touched.
  const gatewayRequests: string[] = [];
  const savedFetch = globalThis.fetch;
  const gatewayContext = { setLiveAttachState() {}, isModelLoadInProgress: () => false } as unknown as PluginContext;
  const gatewayPlugin = new ConnectPlugin();
  let fleetStarted = 0, fleetAttached = 0;
  const diagnosticsRequests: string[] = [];
  let diagnostics: DiagnosticsStreamer | undefined;
  const FOLLOWER_BOOT_SUBSYSTEMS = {
    interfaces: { site: 'InterfaceManager.activate + model-load forwarding', async start() {
      interfaces.onModelLoaded(loaded, viewer, true);
      await interfaces.activate(adapter.id, { ...INTERFACE_DEFAULTS, autoConnect: false });
    }, observe: () => activeCount > 0 && interfaces.getActive() === adapter },
    'connect-stream': { site: 'ConnectPlugin.onModelLoaded -> real WebSocketRealtimeInterface.connect', async start() {
      // Lease behavior has its own probe; avoid triggering file sync while attaching the stream.
      configureDocumentLease(false);
      connect.onModelLoaded(loaded, viewer);
      if (!isFollowerBoot()) await vi.waitFor(() => {
        const stream = (connect as unknown as { wsStream: WebSocketRealtimeInterface | null }).wsStream;
        if (!stream?.isConnected) throw new Error('WS facade has not connected');
      }, { timeout: 5_000 });
      configureDocumentLease(true);
    }, observe: () => wireRequests.includes('connect') },
    'connect-gateway': { site: 'ConnectPlugin.init -> auto-connect probe + ConnectStatusPoll against a healthy gateway', async start() {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        gatewayRequests.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname);
        return new Response(JSON.stringify({ status: 'ok', version: '6.9.0', capabilities: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      gatewayPlugin.init(viewer, gatewayContext);
      if (!isFollowerBoot()) await vi.waitFor(() => { if (gatewayRequests.length === 0) throw new Error('no gateway request'); });
      else await new Promise(resolve => setTimeout(resolve, 100));
    }, observe: () => gatewayRequests.length > 0 },
    'diagnostics-connect': { site: 'DiagnosticsStreamer.start -> origin /health probe + POST /diag/client-log against a healthy gateway', async start() {
      resetDiagnosticsConnectOriginForTests(null);
      const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost').pathname;
        if (path === '/health' || path.startsWith('/diag/')) diagnosticsRequests.push(`${(init?.method ?? 'GET').toUpperCase()} ${path}`);
        return new Response(path === '/health' ? JSON.stringify({ status: 'ok', version: '6.9.0', capabilities: {} }) : null,
          { status: path === '/health' ? 200 : 204, headers: { 'content-type': 'application/json' } });
      };
      globalThis.fetch = answer as typeof fetch;
      // The origin probe needs a page: give the node environment one for the duration of this probe only.
      const g = globalThis as unknown as { window?: unknown; location?: unknown };
      const savedWindow = g.window, savedLocation = g.location;
      g.location = new URL('http://localhost/'); g.window = { location: g.location };
      try {
        diagnostics = new DiagnosticsStreamer({ fetch: answer as typeof fetch });
        await diagnostics.start();
        // The streamer batches for one second before its first POST: observe past that window in both roles.
        if (!isFollowerBoot()) await vi.waitFor(() => { if (!diagnosticsRequests.includes('POST /diag/client-log')) throw new Error('no diagnostics POST'); }, { timeout: 5_000 });
        else await new Promise(resolve => setTimeout(resolve, 1_300));
      } finally {
        if (savedWindow === undefined) delete g.window; else g.window = savedWindow;
        if (savedLocation === undefined) delete g.location; else g.location = savedLocation;
      }
    }, observe: () => diagnosticsRequests.includes('GET /health') && diagnosticsRequests.includes('POST /diag/client-log') },
    'fmu-provisioning': { site: 'FmuProvisioningPlugin.init + reconcileNow -> createInstance for real RVFmu', async start() {
      fmu.init(viewer); fmu.reconcileNow();
      if (!isFollowerBoot()) await vi.waitFor(() => {
        if (!fmuComponent.interfaceId) throw new Error('FMU has not acquired an instance');
      });
    }, observe: () => fmuGatewayListeners.size > 0 && fmuComponent.interfaceId === 'fmu-probe' },
    'connect-lease': { site: 'transitionConnectDocument + adoptConnectDocumentLease', async start() {
      const discoveriesBefore = wireRequests.filter(type => type === 'discover').length;
      await transitionConnectDocument(document);
      adoptConnectDocumentLease('adopted', document, document);
      // A lease change invalidates discovery. Let the production scheduler re-read the catalog
      // before the synchronous tick loop: initial sync cannot commit values until it is applied.
      if (!isFollowerBoot()) await vi.waitFor(() => {
        if (wireRequests.filter(type => type === 'discover').length <= discoveriesBefore) {
          throw new Error('WS facade has not rediscovered signals after the lease change');
        }
      });
    }, observe: () => getConnectLease().leaseId !== null },
    'connect-seat': { site: 'setConnectSeatTransport + acquireConnectWriteSeat', start() {
      setConnectSeatTransport(seatRequest); acquireConnectWriteSeat();
    }, observe: () => getConnectWriteSeat().mine },
    'logic-engine': { site: 'SimulationController._attachLogicSystems -> RVLogicEngine.start', start: attach,
      observe: () => logic.isStarted },
    'des-runner': { site: 'DESRunner.start -> material-flow setup writes to the boot store', start() {
      des.start([desProbe], { root: desRoot, host: desHost });
    },
      observe: () => (des as unknown as { _started: boolean })._started },
    'signal-bindings': { site: 'SimulationController load creates SignalBindingManager, then saved mappings bind', start() {
      attach();
      host.signalBindingManager?.bind('Conveyor', conveyor, { slot: 'Flow.Run', signal: 'PLC.Run',
        interfaceId: 'plc', direction: 'plcOutput', enabled: true });
    }, observe: () => (host.signalBindingManager?.getLinksForSource().get('PLC.Run')?.length ?? 0) > 0 },
    'behavior-scripts': { site: 'BehaviorManager.attach/bind and WebComponentPlugin script setup/callbacks', async start() {
      detachBehavior = behaviors.attach(host, () => root, () => 'boot-probe.glb');
      scripts.init(viewer, scriptContext); scripts.onModelLoaded(loaded, viewer);
      await scripts.whenWired(); emit('model-logic-activated');
    }, observe: () => behaviors.activeCount > 0 && behaviorBinds > 0 && scriptControllers > 0
      && scripts.instances.some(instance => instance.ok) },
    'fleet-runtime': { site: 'FleetPlugin.tryBind -> binder.createRun -> runtime.start + backend.attach (POST tick)', async start() {
      const listeners = new Map<string, Array<() => void>>();
      const fleetViewer = { simulationKernel: null, _simLoop: {}, inStructuralEdit: false, simTime: 0, whenSceneReady: () => Promise.resolve(),
        getPlugin: () => undefined, on: (name: string, fn: () => void) => { listeners.set(name, [...(listeners.get(name) ?? []), fn]); return () => {}; } };
      const plugin = new FleetPlugin({ apiVersion: 1, id: 'fleet-probe', config: {} }, {
        bindContinuous: () => ({ ok: true, backend: { kind: 'continuous', onClockRestart: null, onSnapshotRestored: null,
          attach: () => { fleetAttached++; return () => {}; }, dispose: () => {} } }),
        createRun: () => ({ adapters: { kind: 'continuous' }, dispatcher: { orders: { }, station: () => ({}) }, start: () => { fleetStarted++; },
          prepareReset: () => {}, dispose: () => {}, frame: () => {}, kick: () => {}, setRng: () => {}, scheduleNow: () => {} }),
        reconfigure: () => {},
      } as never);
      plugin.init(fleetViewer as unknown as RVViewer, { simLoop: {} } as unknown as PluginContext);
      plugin.onModelLoaded({ root: new Object3D() } as unknown as LoadResult);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }, observe: () => fleetStarted > 0 && fleetAttached > 0 },
    'recording-play-on-start': { site: 'SimulationController playOnStart branch -> RVDrivesPlayback.play', start: attach,
      observe: () => playback.isPlaying },
    'source-spawn': { site: 'RVSource.update -> spawn + RVTransportManager.activatePreplaced', start() {
      tm.activatePreplaced(); spawnTick();
    }, observe: () => tm.mus.length > 0 && source.Created > 0 },
  } satisfies Record<string, BootProbe>;

  function spawnTick() {
    const mu = source.update(1 / 60, true, true);
    if (mu) tm.trackSpawnedMU(mu);
  }
  return {
    store, FOLLOWER_BOOT_SUBSYSTEMS, logic, source, tm, behaviors, listeners,
    leaseRequest, seatRequest, leaseBefore, seatBefore, fmuApi, createScriptHost, scripts,
    scriptSubscriptionCount: () => subscriptions.mock.calls.filter(([name]) => name === 'ScriptTrigger').length,
    get behaviorCalls() { return behaviorCalls; },
    tick() {
      interfaces.onFixedUpdatePre(1 / 60); interfaces.onFixedUpdatePost(1 / 60);
      for (const receive of ports) receive({ type: 'delta', signals: { Stream: 1 } });
      // Plugin hooks are normally dispatched by the sim loop; call the real stream's hooks here.
      const stream = (connect as unknown as { wsStream: WebSocketRealtimeInterface | null }).wsStream;
      stream?.onFixedUpdatePre(1 / 60); stream?.onFixedUpdatePost(1 / 60);
      logic.fixedUpdate(1 / 60); host.signalBindingManager?.tick(1 / 60);
      behaviors.tick(1 / 60); scripts.onFixedUpdatePre(1 / 60); scripts.onFixedUpdatePost(1 / 60);
      playback.update(1 / 60); spawnTick();
      des.getManager().processAnimated(1 / 60);
    },
    dispose() {
      // Dispose the stream synchronously; document leasing is checked by the lease probe.
      diagnostics?.stop(); resetDiagnosticsConnectOriginForTests(null);
      configureDocumentLease(false); gatewayPlugin.dispose(); globalThis.fetch = savedFetch; fmu.dispose(); fmuComponent.dispose(); connect.dispose(); scripts.dispose();
      interfaces.dispose(); detachBehavior(); des.dispose();
      host.signalBindingManager?.dispose(); playback.pause(); tm.reset(true); source.dispose();
      geometry.dispose(); material.dispose(); binaryResources.releaseDocument(resourceOwner);
      resetConnectDocumentLease(); resetConnectWriteSeat();
    },
  };
}

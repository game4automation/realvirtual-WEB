// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Reuse all existing Model-mode scenarios without changing their expectations.
import './connection-mode.test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { ConnectionModeController, RVConnectionMode, parseTakeover, type ConnectionModeHost } from '../src/core/engine/rv-connection-mode';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { RVLogicEngine } from '../src/core/engine/rv-logic-engine';
import { StepState, RVSetSignalBool } from '../src/core/engine/rv-logic-step';
import { claimLiveControl, isSignalLiveControlled, liveControlOwners, resetSlotAuthority, subscribeLiveControl } from '../src/core/engine/rv-slot-authority';
import { DEFAULT_HOLD_MS } from '../src/core/engine/rv-signal-binding-manager';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { ConnectPlugin } from '../src/plugins/connect-plugin';
import { getConnectSnapshot } from '../src/core/hmi/connect-store';
import type { ConnectInterface, ConnectSnapshot } from '../src/core/hmi/connect-types';
import { BaseIndustrialInterface, type SignalDescriptor, type SignalValue } from '../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import type { RVViewer } from '../src/core/rv-viewer';

const cleanups: Array<() => void> = [];

class Adapter extends BaseIndustrialInterface {
  readonly protocolName = 'Test';
  discovered: SignalDescriptor[] = [];
  constructor(readonly id: string) { super(); }
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected sendSignals(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return this.discovered; }
  push(values: Record<string, SignalValue>): void {
    for (const [name, value] of Object.entries(values)) this.pendingIncoming.set(name, value);
  }
  async announce(names: string[]): Promise<void> {
    this.discovered = names.map(name => ({ name, type: 'bool', direction: 'output', initialValue: false }));
    if (this.isConnected) await this.rediscover();
  }
  fail(): void {
    // Exercise the real adapter lifecycle without opening a protocol transport.
    (this as unknown as { setConnectionState(state: 'error', error: string): void })
      .setConnectionState('error', 'test connection loss');
  }
}

function rig(raw: unknown = 'Signal') {
  const root = new Object3D(); root.name = 'Model';
  const registry = new NodeRegistry();
  const store = new SignalStore();
  for (const [name, type] of [['q1', 'PLCOutputBool'], ['q2', 'PLCOutputBool'], ['local', 'PLCOutputBool'],
    ['text', 'PLCOutputText'], ['SIM_Helper', 'PLCOutputBool'], ['input', 'PLCInputBool']] as const) {
    const node = new Object3D(); node.name = name; root.add(node);
    registerSignal(node, type, { Name: name, Status: { Value: type.endsWith('Text') ? '' : false } },
      NodeRegistry.computeNodePath(node), store, registry);
  }
  const logic = new Object3D(); logic.name = 'LocalLogic';
  logic.userData.realvirtual = { LogicStep_SerialContainer: { Active: 'Disconnected' } };
  const delay = new Object3D(); delay.name = 'Wait';
  delay.userData.realvirtual = { LogicStep_Delay: { Duration: 1e9 } };
  logic.add(delay); root.add(logic);
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  const engine = RVLogicEngine.build(root, registry, store);
  const component = new RVConnectionMode(new Object3D());
  component.Takeover = raw as RVConnectionMode['Takeover']; component.init();
  const host: ConnectionModeHost = {
    connectionState: 'Connected',
    setConnectionState(state) { (this as { connectionState: string }).connectionState = state; },
    syncLogicConnection() { engine.setConnected(this.connectionState === 'Connected'); },
  };
  const setState = vi.spyOn(host, 'setConnectionState');
  const controller = new ConnectionModeController(host);
  controller.attach(component, ConnectionModeController.outputNames(registry));
  engine.start(false);
  cleanups.push(() => controller.clearSignalTakeover());
  const viewer = { signalStore: store, connectionMode: controller, on: () => () => {}, emit: () => {},
    setConnectionState: (state: 'Connected' | 'Disconnected') => host.setConnectionState(state) } as unknown as RVViewer;
  const adapter = async (id = 'direct', names = ['q1']) => {
    const iface = new Adapter(id);
    await iface.announce(names);
    iface.onModelLoaded({} as never, viewer);
    cleanups.push(() => iface.dispose());
    await iface.connect({} as InterfaceSettings);
    return iface;
  };
  return { host, controller, store, component, engine, viewer, adapter, setState };
}

function source(id: string, names: string[], enabled = true): ConnectInterface {
  return { id, name: `Label ${id}`, type: 'S7', enabled,
    signals: names.map(name => ({ name, type: 'PLCOutputBool', protocolAddress: '', record: false })) };
}

/** Use the real phase-2 provider diff and part-B hook without REST polling. */
async function gateway(r: ReturnType<typeof rig>, interfaces: ConnectInterface[]) {
  const transport = new Adapter('gateway');
  transport.setProviderProvenanceEnabled(false);
  transport.onModelLoaded({} as never, r.viewer);
  cleanups.push(() => transport.dispose());
  const plugin = new ConnectPlugin() as unknown as {
    viewer: RVViewer; wsStream: Adapter; syncProviders(snapshot: ConnectSnapshot): void;
  };
  plugin.viewer = r.viewer; plugin.wsStream = transport;
  const sync = (next: ConnectInterface[], states: Record<string, string> = {}) => {
    plugin.syncProviders({ ...getConnectSnapshot(), state: 'connected', gatewayUnreachable: false,
      interfaces: next, interfaceStatus: Object.fromEntries(next.map(iface =>
        [iface.id, { status: states[iface.id] ?? 'Connected' }])) } as ConnectSnapshot);
  };
  sync(interfaces); // Register supplier before transport discovery: gateway must never own.
  await transport.connect({} as InterfaceSettings);
  return { transport, sync };
}

describe('ConnectionMode.Takeover = Signal (plan-2406 phase 3B)', () => {
  beforeEach(() => { vi.useFakeTimers(); resetSlotAuthority(); clearAllProblems(); });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    resetSlotAuthority(); clearAllProblems(); vi.useRealTimers(); vi.restoreAllMocks();
  });

  it('claims only announced model outputs before the first value, keeps Simulation and local logic running', async () => {
    const r = rig();
    const iface = await r.adapter('direct', ['q1', 'text', 'SIM_Helper', 'input', 'foreign']);
    expect(isSignalLiveControlled('q1')).toBe(true);
    expect(isSignalLiveControlled('text')).toBe(true);
    for (const name of ['q2', 'local', 'SIM_Helper', 'input', 'foreign']) expect(isSignalLiveControlled(name)).toBe(false);
    expect(r.store.get('q1')).toBe(false); // No incoming value has been pushed.
    expect(r.host.connectionState).toBe('Disconnected');
    expect(r.controller.state).toMatchObject({ mode: 'Simulation', locked: false, takeover: false, held: false });
    // RV_SimulationMode's host predicate is connectionState === Disconnected.
    expect(r.host.connectionState === 'Disconnected').toBe(true);
    expect([StepState.Active, StepState.Waiting]).toContain(r.engine.roots[0].state);
    iface.push({ q1: true }); iface.onFixedUpdatePre(1 / 60);
    expect(r.store.get('q1')).toBe(true);
    // The consumer of this tick sees the external level; unrelated logic still writes.
    new RVSetSignalBool(r.store.getPath('q1')!, false, r.store).start();
    new RVSetSignalBool(r.store.getPath('local')!, true, r.store).start();
    expect(r.store.get('q1')).toBe(true);
    expect(r.store.get('local')).toBe(true);
    expect(r.setState.mock.calls.some(([state]) => state === 'Connected')).toBe(false);
    expect(r.controller.state.mode).toBe('Simulation');
    r.controller.setMode('PLC');
    expect(r.host.connectionState).toBe('Connected');
    r.controller.setMode('Simulation');
    expect(r.controller.state.held).toBe(false);
    iface.push({ q1: false }); iface.onFixedUpdatePre(1 / 60);
    expect(r.store.get('q1')).toBe(false);
  });

  it('uses the embedded industrial adapter id as owner (9.2a)', async () => {
    const r = rig(); await r.adapter('embedded', ['q1']);
    expect([...liveControlOwners('q1')]).toEqual(['interface:embedded']);
  });

  it.each(['disconnect', 'error'] as const)('releases after 800 ms on %s and reconnect within the hold has no edge', async loss => {
    const r = rig(); const iface = await r.adapter();
    const edges: boolean[] = []; subscribeLiveControl('q1', live => edges.push(live));
    const lose = () => loss === 'error' ? iface.fail() : iface.disconnect();
    lose(); vi.advanceTimersByTime(DEFAULT_HOLD_MS - 1);
    expect(isSignalLiveControlled('q1')).toBe(true);
    await iface.connect({} as InterfaceSettings);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS + 1);
    expect(edges).toEqual([]);
    lose(); vi.advanceTimersByTime(DEFAULT_HOLD_MS - 1);
    expect(isSignalLiveControlled('q1')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isSignalLiveControlled('q1')).toBe(false);
    expect(edges).toEqual([false]);
    expect(r.host.connectionState).toBe('Disconnected');
  });

  it('unannounces only one signal and preserves a separate binding owner', async () => {
    const r = rig(); const iface = await r.adapter('direct', ['q1', 'q2']);
    claimLiveControl('q1', 'binding');
    await iface.announce(['q2']); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect([...liveControlOwners('q1')]).toEqual(['binding']);
    expect([...liveControlOwners('q2')]).toEqual(['interface:direct']);
    await iface.announce([]); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(isSignalLiveControlled('q2')).toBe(false);
  });

  it('follows real CONNECT provider diffs: disabling and withdrawing one output while transport stays up', async () => {
    const r = rig();
    const { transport, sync } = await gateway(r, [source('A', ['q1', 'q2']), source('B', ['local'])]);
    expect([...liveControlOwners('q1')]).toEqual(['interface:A']);
    sync([source('A', ['q2']), source('B', ['local'])]);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(isSignalLiveControlled('q1')).toBe(false);
    expect([...liveControlOwners('q2')]).toEqual(['interface:A']);
    sync([source('A', ['q2'], false), source('B', ['local'])]);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect(isSignalLiveControlled('q2')).toBe(false);
    expect([...liveControlOwners('local')]).toEqual(['interface:B']);
    expect(transport.isConnected).toBe(true);
    expect(r.controller.state.mode).toBe('Simulation');
  });

  it('reports both supplier labels for conflicting owners, keeps both claims and last-writer values, clears on release', async () => {
    const r = rig();
    const { transport, sync } = await gateway(r, [source('A', ['q1']), source('B', ['q1'])]);
    expect([...liveControlOwners('q1')].sort()).toEqual(['interface:A', 'interface:B']);
    const problem = getProblems().find(entry => entry.code === 'external-output-conflict');
    expect(problem?.detail).toContain('Label A'); expect(problem?.detail).toContain('Label B');
    const direct = await r.adapter('third', ['q1']);
    direct.push({ q1: true }); direct.onFixedUpdatePre(1 / 60);
    expect(r.store.get('q1')).toBe(true);
    transport.push({ q1: false }); transport.onFixedUpdatePre(1 / 60);
    expect(r.store.get('q1')).toBe(false);
    direct.disconnect();
    sync([source('A', ['q1'])]); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect([...liveControlOwners('q1')]).toEqual(['interface:A']);
    expect(getProblems().filter(entry => entry.code === 'external-output-conflict')).toEqual([]);
  });

  it('hands a name between CONNECT owners without clearing its gate; holds are per owner', async () => {
    const r = rig(); const { sync } = await gateway(r, [source('A', ['q1'])]);
    const edges: boolean[] = []; subscribeLiveControl('q1', value => edges.push(value));
    sync([source('B', ['q1'])]);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS / 2);
    sync([source('B', ['q1'])], { B: 'Disconnected' });
    vi.advanceTimersByTime(DEFAULT_HOLD_MS / 2);
    expect([...liveControlOwners('q1')]).toEqual(['interface:B']);
    expect(edges).toEqual([]);
    vi.advanceTimersByTime(DEFAULT_HOLD_MS / 2);
    expect(edges).toEqual([false]);
  });

  it('cancels pending releases and conflicts on model clear', async () => {
    const r = rig(); const { transport } = await gateway(r, [source('A', ['q1']), source('B', ['q1'])]);
    transport.disconnect(); r.controller.clearSignalTakeover();
    expect(isSignalLiveControlled('q1')).toBe(false);
    expect(getProblems().filter(entry => entry.code === 'external-output-conflict')).toEqual([]);
    claimLiveControl('q1', 'interface:A'); vi.advanceTimersByTime(DEFAULT_HOLD_MS);
    expect([...liveControlOwners('q1')]).toEqual(['interface:A']);
  });

  it('waits for complete output discovery when sources announced before scene readiness', () => {
    const r = rig(); r.controller.setModelOutputs([]);
    r.controller.interfaceConnected('early'); r.controller.interfaceSources('early', ['q1']);
    expect(isSignalLiveControlled('q1')).toBe(false);
    r.controller.setModelOutputs(['q1']);
    expect([...liveControlOwners('q1')]).toEqual(['interface:early']);
  });

  it.each([undefined, 'unknown', 'signal', null])('reads %s as Model in component init and attach', raw => {
    expect(parseTakeover(raw)).toBe('Model');
    const r = rig(raw); r.component.Takeover = raw as RVConnectionMode['Takeover'];
    r.component.init(); expect(r.component.Takeover).toBe('Model');
    r.component.Takeover = raw as RVConnectionMode['Takeover'];
    r.controller.attach(r.component, ['q1']);
    r.controller.interfaceConnected('A'); r.controller.interfaceSources('A', ['q1']);
    expect(isSignalLiveControlled('q1')).toBe(false);
    expect(r.controller.takeoverScope).toBe('Model');
    expect(r.controller.interfaceWrites('A', ['q1'])).toBe(true);
    expect(r.host.connectionState).toBe('Connected');
  });
});

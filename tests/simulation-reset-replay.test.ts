// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2319 §9.4 — no reset from a replay (F5, R3, SOL #3).
 *
 *  - a request that is already true at load is an initial read, not an edge;
 *  - a request held true across a Panel/MCP reset is re-applied by `reapplyAll`
 *    inside that reset — no second reset, no recursion;
 *  - the real reconnect path (disconnect → the remote flips false→true while
 *    away → reconnect snapshot → PRE flush → re-apply) triggers nothing, for a
 *    wired slot and for a directly bound slot; the next genuine edge does.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { slotCommand, slotNeutralize } from '../src/core/engine/rv-slot-io';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import {
  REQUEST, countResets, flush, installTestRuntime, plcWriter, resetComponentsOf, resetFixtureGlb, resetRig, runtimeOf,
  sameInstances, type ResetRig,
} from './helpers/simulation-reset-fixture';

let handle: TestViewerHandle | null = null;
const rigs: ResetRig[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  for (const r of rigs.splice(0)) r.dispose();
  handle?.dispose(); handle = null;
});

async function loaded(requestValue = false) {
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  installTestRuntime(viewer);
  await viewer.loadModel('reset-replay.glb', { data: await resetFixtureGlb({ extras: { MinInterval: 0 }, requestValue }) });
  const resets = countResets(viewer); cleanups.push(resets.off);
  return { viewer, store: viewer.signalStore!, plc: plcWriter(viewer.signalStore!), resets };
}

describe('initial read and reset re-apply (§9.4)', () => {
  it('a request that is true at load resets nothing, and stays locked until it was low', async () => {
    const { viewer, store, plc, resets } = await loaded(true);
    expect(store.get(REQUEST)).toBe(true);
    await flush();
    expect(resets.count).toBe(0);
    const [c] = resetComponentsOf(viewer);
    expect(runtimeOf(viewer)!.isArmed(c)).toBe(false);
    plc.set(REQUEST, false);
    plc.set(REQUEST, true);
    await flush();
    expect(resets.count).toBe(1);
  });

  it('a request held true across a Panel/MCP reset is replayed, never re-triggered (no recursion)', async () => {
    const { viewer, plc, resets } = await loaded(false);
    plc.set(REQUEST, true);
    await flush();
    expect(resets.count).toBe(1);
    ensureSimCommandsRegistered();
    for (const origin of ['ui', 'mcp'] as const) {
      const result = await commandRegistry.execute('sim.reset', {}, { origin, viewer });
      expect(result.ok).toBe(true);
      await flush();
    }
    expect(resets.count).toBe(3); // the two explicit resets, nothing from the held level
    await flush();
    expect(resets.count).toBe(3);
  });

  it('a held-true request from load survives a Panel reset without a reset of its own', async () => {
    const { viewer, resets } = await loaded(true);
    ensureSimCommandsRegistered();
    await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer });
    await flush();
    expect(resets.count).toBe(1);
  });
});

/** Real interface input buffer and initial-sync lifecycle, without a network endpoint. */
class TestInterface extends BaseIndustrialInterface {
  readonly id = 'test-interface';
  readonly name = 'Test interface';
  readonly protocolName = 'Test';
  constructor(private readonly _signal: string) { super(); }
  protected async doConnect() {}
  protected doDisconnect() {}
  protected sendSignals() {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> {
    return [{ name: this._signal, type: 'bool', direction: 'output', initialValue: false }];
  }
  receive(values: Record<string, boolean | number>) { this.bufferIncoming(values); }
  commit(relay?: () => void) {
    this.onFixedUpdatePre(1 / 60);
    relay?.();
    this.onFixedUpdatePost(1 / 60);
  }
}

function rig(): ResetRig {
  const r = resetRig();
  rigs.push(r);
  return r;
}

describe('reconnect snapshot (§9.4, SOL #3)', () => {
  it('wired slot: the snapshot and its re-apply trigger nothing; the next genuine edge resets once', async () => {
    const r = rig();
    r.add('Reset');
    const iface = new TestInterface(REQUEST);
    iface.onModelLoaded({} as LoadResult, r.viewer);
    cleanups.push(() => iface.dispose());
    await iface.connect({ autoConnect: false } as InterfaceSettings);
    iface.receive({ [REQUEST]: false }); iface.commit();
    iface.disconnect();
    // The remote rose while we were away; the reconnect delivers the new level.
    await iface.connect({ autoConnect: false } as InterfaceSettings);
    iface.receive({ [REQUEST]: true }); iface.commit();
    expect(r.store.get(REQUEST)).toBe(true);
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    r.reapply.reapplyAll(); // a later re-apply of the same level
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    iface.receive({ [REQUEST]: false }); iface.commit();
    iface.receive({ [REQUEST]: true }); iface.commit();
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });

  it('direct slot: the snapshot relayed by the binding PRE tick triggers nothing; the next edge resets once', async () => {
    const r = rig();
    const c = r.add('Reset', { wired: false });
    expect(c.resetActive).toBe(false);
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    Object.assign(r.viewer, { signalBindingManager: manager });
    manager.bind('reset', c.node, {
      kind: 'direct-property', componentPath: '.', slot: 'SignalReset', signal: 'RemoteReset',
      interfaceId: 'test-interface', direction: 'plcOutput', enabled: true,
    });
    const iface = new TestInterface('RemoteReset');
    iface.onModelLoaded({} as LoadResult, r.viewer);
    cleanups.push(() => iface.dispose());
    const relay = () => manager.tick(1 / 60);
    await iface.connect({ autoConnect: false } as InterfaceSettings);
    iface.receive({ RemoteReset: false }); iface.commit(relay);
    expect(c.resetActive).toBe(true);
    expect(sameInstances(r.runtime.instances, [c])).toBe(true);
    iface.disconnect(); relay();
    await iface.connect({ autoConnect: false } as InterfaceSettings);
    iface.receive({ RemoteReset: true }); iface.commit(relay);
    expect(c.resetValue).toBe(true);
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    r.reapply.reapplyAll();
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    iface.receive({ RemoteReset: false }); iface.commit(relay);
    iface.receive({ RemoteReset: true }); iface.commit(relay);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });

  it('direct slot: a reset lock survives disconnect and a low reconnect snapshot; only a live low re-arms', async () => {
    const r = rig();
    const c = r.add('Reset', { wired: false });
    const manager = new SignalBindingManager(r.store, r.registry);
    cleanups.push(() => manager.dispose());
    Object.assign(r.viewer, { signalBindingManager: manager });
    manager.bind('reset', c.node, {
      kind: 'direct-property', componentPath: '.', slot: 'SignalReset', signal: 'RemoteReset',
      interfaceId: 'test-interface', direction: 'plcOutput', enabled: true,
    });
    const iface = new TestInterface('RemoteReset');
    iface.onModelLoaded({} as LoadResult, r.viewer);
    cleanups.push(() => iface.dispose());
    const relay = () => manager.tick(1 / 60);
    await iface.connect({ autoConnect: false } as InterfaceSettings);
    iface.receive({ RemoteReset: false }); iface.commit(relay);
    iface.receive({ RemoteReset: true }); iface.commit(relay);
    await flush();
    expect(r.viewer.resetCalls).toBe(1); // the genuine edge
    expect(r.runtime.isArmed(c)).toBe(false); // held true into the reset: locked
    iface.disconnect(); relay();
    // While away the remote fell; the reconnect delivers the low as a snapshot.
    await iface.connect({ autoConnect: false } as InterfaceSettings);
    iface.receive({ RemoteReset: false }); iface.commit(relay);
    expect(c.resetActive).toBe(true);
    expect(c.resetValue).toBe(false);
    expect(r.runtime.isArmed(c)).toBe(false); // a replay only moves the baseline
    iface.receive({ RemoteReset: true }); iface.commit(relay);
    await flush();
    expect(r.viewer.resetCalls).toBe(1); // no live low in between: stays locked
    iface.receive({ RemoteReset: false }); iface.commit(relay);
    expect(r.runtime.isArmed(c)).toBe(true); // the genuine live low re-arms
    iface.receive({ RemoteReset: true }); iface.commit(relay);
    await flush();
    expect(r.viewer.resetCalls).toBe(2);
  });

  it('direct slot: after a reset, a neutralised binding and a low replay stay locked; a live low re-arms', async () => {
    const r = rig();
    const c = r.add('Reset', { wired: false });
    slotCommand(c, 'SignalReset', false); // bound live at low: the initial read arms
    expect(r.runtime.isArmed(c)).toBe(true);
    slotCommand(c, 'SignalReset', true); // genuine edge
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    expect(r.runtime.isArmed(c)).toBe(false); // held true into the reset: locked
    slotNeutralize(c, 'SignalReset'); // the binding goes (disconnect / unbind)
    expect(c.resetActive).toBe(false);
    slotCommand(c, 'SignalReset', false, { replay: true }); // reconnect: the low arrives as a snapshot
    expect(c.resetActive).toBe(true);
    expect(r.runtime.isArmed(c)).toBe(false); // a replay only moves the baseline (signals 7)
    r.reapply.reapplyAll(); // and its later re-apply as well
    expect(r.runtime.isArmed(c)).toBe(false);
    slotCommand(c, 'SignalReset', true); // a rise without a live low in between
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
    slotCommand(c, 'SignalReset', false); // the genuine live low re-arms
    expect(r.runtime.isArmed(c)).toBe(true);
    slotCommand(c, 'SignalReset', true);
    await flush();
    expect(r.viewer.resetCalls).toBe(2);
  });

  it('an unsynchronised source is a snapshot, not an edge', async () => {
    const r = rig();
    r.add('Reset');
    r.store.registerSignalProvider({ interfaceId: 'remote', signal: REQUEST }, true);
    r.store.setInterfaceSynchronized('remote', false);
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    r.store.setInterfaceSynchronized('remote', true);
    r.plc.set(REQUEST, false);
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });

  it('treats a CONNECT reconnect level as replay until the transport and provider are both ready', async () => {
    const r = rig();
    r.add('Reset');
    r.store.registerSignalProvider({ interfaceId: 'plc', signal: REQUEST }, true);
    r.store.setProviderTransport('websocket-realtime', ['plc']);
    r.store.setInterfaceSynchronized('websocket-realtime', false);
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    r.store.setInterfaceSynchronized('websocket-realtime', true);
    r.reapply.reapplyAll();
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    r.plc.set(REQUEST, false);
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });
});

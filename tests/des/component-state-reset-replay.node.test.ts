// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-971 (decision b) - the REAL reset path. A Station whose StateSignal slot is bound to a text
 * signal carrying 'Failure': a reset clears the override (clearMUState inside runner.reset) and
 * the viewer's reapply replay - which runs LAST in resetSimulation / resetCycleOwners - applies the
 * level again, so the new run books Failure from its start.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { runnerFixture } from './runner-fixture';
import { SignalReapplyRegistry, setActiveSignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { whenStateSignalsWired } from '../../src/core/material-flow/material-flow-self';

afterEach(() => setActiveSignalReapplyRegistry(null));

describe('StateSignal across a real DES reset', () => {
  it('the replayed level books Failure again from the start of the new run', async () => {
    const registry = new SignalReapplyRegistry();
    setActiveSignalReapplyRegistry(registry);
    const scene = new Scene();
    const node = new Object3D(); node.name = 'Station';
    node.userData.realvirtual = { Station: { ProcessingTime: 5, StateSignal: 'Machine/StateSig' } };
    scene.add(node);
    const store = new SignalStore();
    store.register('StateSig', 'Machine/StateSig', 'Failure');
    const fx = runnerFixture(scene, 42, null, undefined, true, store);
    const station = fx.components[0];
    fx.runner.start([], { root: scene, host: fx.host });
    await whenStateSignalsWired();   // the StateSignal wiring loads lazily
    fx.manager.processAnimated(10);
    expect(station.getStatistics().states['Failure']?.duration ?? 0).toBeGreaterThan(9);

    fx.runner.reset();                 // phase 1 of the viewer reset: executor reset -> clearMUState
    expect((station as unknown as { stateOverride: string | null }).stateOverride).toBeNull();
    registry.reapplyAll();             // the viewer's LAST step
    expect((station as unknown as { stateOverride: string | null }).stateOverride).toBe('Failure');

    fx.runner.start([], { root: scene, host: fx.host });
    await whenStateSignalsWired();   // the StateSignal wiring loads lazily
    fx.manager.processAnimated(10);
    const st = station.getStatistics();
    expect(st.currentState).toBe('Failure');
    expect(st.states['Failure'].duration).toBeGreaterThan(9);
    expect(st.states['Empty']?.duration ?? 0).toBeLessThan(0.01);
  });
});

describe('StateSignal across a real DES reset, viewer order (reset, start, replay)', () => {
  it('a replay after the restart books Failure from the new run start', async () => {
    const registry = new SignalReapplyRegistry();
    setActiveSignalReapplyRegistry(registry);
    const scene = new Scene();
    const node = new Object3D(); node.name = 'Station';
    node.userData.realvirtual = { Station: { ProcessingTime: 5, StateSignal: 'Machine/StateSig' } };
    scene.add(node);
    const store = new SignalStore();
    store.register('StateSig', 'Machine/StateSig', 'Failure');
    const fx = runnerFixture(scene, 42, null, undefined, true, store);
    fx.runner.start([], { root: scene, host: fx.host });
    await whenStateSignalsWired();   // the StateSignal wiring loads lazily
    fx.manager.processAnimated(10);
    fx.runner.reset();
    fx.runner.start([], { root: scene, host: fx.host });
    await whenStateSignalsWired();   // the StateSignal wiring loads lazily   // phase 3 simulation-start
    registry.reapplyAll();                                  // LAST step of resetSimulation
    fx.manager.processAnimated(10);
    const st = fx.components[0].getStatistics();
    expect(st.currentState).toBe('Failure');
    expect(st.states['Failure'].duration).toBeGreaterThan(9);
  });
});

describe('StateSignal / ST override across a continuous simulation reset', () => {
  async function bind() {
    const { createBindContext } = await import('../../src/core/behavior-runtime');
    const { createSelf } = await import('../../src/core/material-flow/material-flow-self');
    const { defineMaterialFlow } = await import('../../src/core/material-flow/define-material-flow');
    const { StateStatistics } = await import('../../src/core/material-flow/rv-state-statistics');
    const { ensureStateOverrides } = await import('../../src/core/material-flow/rv-state-override');
    const { EventEmitter } = await import('../../src/core/rv-events');
    const { ContextMenuStore } = await import('../../src/core/hmi/context-menu-store');
    const { testAddressRegistry } = await import('../helpers/test-address-registry');
    const def = defineMaterialFlow({ type: 'ResetProbe', kind: 'station', schema: { MaxCapacity: { type: 'number', default: 1 } }, continuous: {} });
    const events = new EventEmitter<Record<string, unknown>>();
    const store = new SignalStore();
    store.register('StateSig', 'Machine/StateSig', '');
    const node = new Object3D(); node.name = 'ResetProbe';
    node.userData.realvirtual = { ResetProbe: { StateSignal: 'Machine/StateSig' } };
    const host = { signalStore: store, on: (e: string, cb: unknown) => events.on(e, cb as never), contextMenu: new ContextMenuStore(),
      drives: [], registry: null, desAddresses: testAddressRegistry(), getPlugin: () => undefined } as never;
    const ctx = createBindContext(node, host, {}).ctx;
    let t = 0;
    const stats = new StateStatistics(() => t);
    createSelf(ctx, def, { mode: 'continuous', statistics: stats });
    await whenStateSignalsWired();
    return { events, store, stats, overrides: ensureStateOverrides(host)!, node, setT: (v: number) => { t = v; } };
  }

  it('ST case: the override is gone after simulation-reset and is not applied again', async () => {
    const f = await bind();
    f.overrides.set(f.node, 'Failure', 'plc:P');
    expect(f.stats.override).toBe('Failure');
    f.events.emit('simulation-reset', undefined as never);
    expect(f.stats.override).toBeNull();
    expect(f.overrides.currentOf(f.node)).toBeUndefined();
  });

  it('signal case: the slot level is applied again by the replay that follows the reset', async () => {
    const registry = new SignalReapplyRegistry();
    setActiveSignalReapplyRegistry(registry);
    const f = await bind();
    f.store.setByPath('Machine/StateSig', 'Failure');
    expect(f.stats.override).toBe('Failure');
    f.events.emit('simulation-reset', undefined as never);
    expect(f.stats.override).toBeNull();
    registry.reapplyAll();
    expect(f.stats.override).toBe('Failure');
  });
});

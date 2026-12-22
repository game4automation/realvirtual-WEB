// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2319 §9.4b — the reset job and the runtime's lifetime (SOL #2, R2 #2, R2 #3).
 *
 *  - a planned job is dropped when the model changes, the model is cleared, the
 *    generation moved, its last participant is gone, or another reset consumed it;
 *  - the runtime lives from the first activation until the viewer is disposed:
 *    model A → clear → model B still resets, a removed and re-added component
 *    works, dispose releases every listener and the facade registration;
 *  - the feature loads on `component:SimulationReset` only.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { Object3D } from 'three';
import { SIMULATION_RESET_FEATURE } from '../src/features/simulation-reset.register';
import {
  SIMULATION_RESET_PARTICIPANT, SIMULATION_RESET_PLUGIN_ID, type SimulationResetPlugin,
} from '../src/features/simulation-reset-runtime';
import { getRegisteredSimulationResets } from '../src/core/engine/rv-simulation-reset';
import { lazyCoreComponentFeatures } from '../src/core/engine/rv-lazy-core-components';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { makeOuter } from './helpers/nested-placement-fixture';
import { cycleRunnerFixture } from './des/cycle-runner-fixture';
import {
  DONE, REQUEST, countResets, flush, installTestRuntime, plcWriter, resetComponentsOf, resetFixtureGlb, resetRig, runtimeOf,
  sameInstances, type ResetRig,
} from './helpers/simulation-reset-fixture';

let handle: TestViewerHandle | null = null;
let embed: RVEmbedViewer | null = null;
const rigs: ResetRig[] = [];
const urls: string[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) r.dispose();
  handle?.dispose(); handle = null;
  embed?.dispose(); embed = null;
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
});

function rig(): ResetRig {
  const r = resetRig();
  rigs.push(r);
  return r;
}

describe('the reset job is dropped when it is no longer valid (§9.4b)', () => {
  it('model cleared before the microtask: no reset, no Done', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    installTestRuntime(viewer);
    await viewer.loadModel('reset-a.glb', { data: await resetFixtureGlb() });
    const store = viewer.signalStore!;
    const resets = countResets(viewer);
    plcWriter(store).set(REQUEST, true);
    expect(runtimeOf(viewer)!.hasPendingJob).toBe(true);
    viewer.clearModel();
    expect(runtimeOf(viewer)!.hasPendingJob).toBe(false);
    await flush();
    expect(resets.count).toBe(0);
    resets.off();
  });

  it('generation changed before the microtask: no reset, the request is cleared', async () => {
    const r = rig(); r.add('Reset');
    r.plc.set(REQUEST, true);
    (r.viewer as unknown as { loadGeneration: number }).loadGeneration++;
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
    expect(r.store.get(DONE)).toBe(false);
    expect(r.runtime.hasPendingJob).toBe(false);
    r.viewer.resetSimulation(); // a later successful reset pulses every registered instance
    expect(r.store.get(DONE)).toBe(true);
  });

  it('last component removed before the microtask: no reset', async () => {
    const r = rig(); const c = r.add('Reset');
    r.plc.set(REQUEST, true);
    c.dispose();
    expect(r.runtime.instances.length).toBe(0);
    await flush();
    expect(r.viewer.resetCalls).toBe(0);
  });

  it('another reset before the microtask consumes the job: one reset in total, Done for the instance', async () => {
    const r = rig(); const c = r.add('Reset');
    r.plc.set(REQUEST, true);
    r.viewer.resetSimulation(); // the Panel button, before the job ran
    expect(r.runtime.hasPendingJob).toBe(false);
    expect(r.runtime.isPulsing(c)).toBe(true);
    expect(r.store.get(DONE)).toBe(true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });

  it('a removed and re-added component works', async () => {
    const r = rig();
    r.add('Reset').dispose();
    r.add('Reset');
    expect(r.runtime.instances).toHaveLength(1);
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });

  it('an instance added during the reset pulses at completion', () => {
    const r = rig(); r.add('Reset');
    let joined: ReturnType<ResetRig['add']> | undefined;
    r.viewer.on('simulation-reset', () => {
      joined = r.add('Joined');
      expect(r.runtime.isPulsing(joined)).toBe(false);
    });
    r.viewer.resetSimulation();
    expect(joined).toBeDefined();
    expect(r.runtime.isPulsing(joined!)).toBe(true);
    expect(r.store.get(DONE)).toBe(true);
  });

  it.each(['dispose', 'unregister'] as const)('an instance removed during the reset by %s does not pulse at completion', (removal) => {
    const r = rig(); const c = r.add('Reset');
    const writes: string[] = [];
    r.store.observeWrites((batch) => { for (const name of batch.keys()) writes.push(name); });
    r.viewer.on('simulation-reset', () => {
      if (removal === 'dispose') c.dispose();
      else r.registry.unregisterSubtree(c.node);
    });
    r.viewer.resetSimulation();
    expect(r.runtime.instances).toHaveLength(0);
    expect(r.runtime.isPulsing(c)).toBe(false);
    expect(r.runtime.hasClockRegistration).toBe(false);
    expect(writes).not.toContain(DONE);
  });

  it('a reset pulses only the instances of its viewer', () => {
    const a = rig(); const b = rig();
    const ca = a.add('Reset'); const cb = b.add('Reset');
    a.viewer.resetSimulation();
    expect(a.runtime.isPulsing(ca)).toBe(true);
    expect(a.store.get(DONE)).toBe(true);
    expect(b.runtime.isPulsing(cb)).toBe(false);
    expect(b.store.get(DONE)).toBe(false);
  });

  it('dispose releases the hub, the viewer listeners, the tick and the facade registration', async () => {
    const r = rig(); const c = r.add('Reset');
    const w = cycleRunnerFixture({ core: false });
    w.start();
    r.clock.event = w.runner.simEvents;
    r.plc.set(REQUEST, true);
    await flush();
    expect(r.runtime.isPulsing(c)).toBe(true);
    expect(r.runtime.hasClockRegistration).toBe(true);
    r.runtime.dispose();
    expect(r.runtime.hasClockRegistration).toBe(false);
    expect(r.clock.tickCallbacks).toBe(0);
    // The id is free again on the facade.
    const off = w.runner.simEvents.registerEventParticipant(SIMULATION_RESET_PARTICIPANT, 0,
      { readSet: () => [], settle: () => false, dueTime: () => null });
    off();
    // No listener left: neither a new instance nor an edge reaches the disposed runtime.
    r.add('Late');
    expect(r.runtime.instances.length).toBe(0);
    r.plc.set(REQUEST, false); r.plc.set(REQUEST, true);
    await flush();
    expect(r.viewer.resetCalls).toBe(1);
  });
});

describe('the runtime lives until the viewer is disposed (§9.4b, R2 #3)', () => {
  it('model A → clear → model B: the same runtime resets by signal in B', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    await viewer.loadModel('reset-a.glb', { data: await resetFixtureGlb({ root: 'CellA', extras: { MinInterval: 0 } }) });
    const runtime = runtimeOf(viewer)!;
    expect(runtime).not.toBeNull();
    viewer.clearModel();
    expect(runtime.instances.length).toBe(0);
    await viewer.loadModel('reset-b.glb', { data: await resetFixtureGlb({ root: 'CellB', extras: { MinInterval: 0 } }) });
    expect(runtimeOf(viewer)).toBe(runtime);
    expect(sameInstances(runtime.instances, resetComponentsOf(viewer))).toBe(true);
    const resets = countResets(viewer);
    plcWriter(viewer.signalStore!).set(REQUEST, true);
    await flush();
    expect(resets.count).toBe(1);
    expect(viewer.signalStore!.get(DONE)).toBe(true);
    resets.off();
  });

  it('editor delete, undo and redo release and restore the instance', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    const joined = await loadAuthoringModel(viewer, 'editor-reset.glb', {
      data: await resetFixtureGlb({ extras: { MinInterval: 0 } }), identity: { label: 'Reset lifecycle' }, keepBaked: false,
    });
    expect(joined.ok).toBe(true);
    const runtime = runtimeOf(viewer)!;
    const [c] = resetComponentsOf(viewer);
    expect(sameInstances(runtime.instances, [c])).toBe(true);
    const path = viewer.registry!.getPathForNode(c.node)!;
    const doc = scratchAssetDocument(viewer, 'Reset lifecycle');
    try {
      await doc.deleteNodes([path]);
      expect(runtime.instances.length).toBe(0);
      await doc.undo();
      expect(sameInstances(runtime.instances, [c])).toBe(true);
      const resets = countResets(viewer);
      plcWriter(viewer.signalStore!).set(REQUEST, true);
      await flush();
      expect(resets.count).toBe(1);
      resets.off();
      await doc.redo();
      expect(runtime.instances.length).toBe(0);
    } finally { doc.dispose(); }
  });

  it('viewer dispose disposes the runtime', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    await viewer.loadModel('reset-a.glb', { data: await resetFixtureGlb() });
    const plugin = viewer.getPlugin<SimulationResetPlugin>(SIMULATION_RESET_PLUGIN_ID)!;
    expect(plugin.runtime).not.toBeNull();
    handle.dispose(); handle = null;
    expect(plugin.runtime).toBeNull();
  });
});

describe('on-demand loading (§9.4b, plugins 9)', () => {
  it('is declared at start, active only with a component:SimulationReset model', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    expect(viewer.features.isDeclared(SIMULATION_RESET_FEATURE)).toBe(true);
    expect(viewer.features.isActive(SIMULATION_RESET_FEATURE)).toBe(false);
    expect(viewer.features.statuses().find((f) => f.id === SIMULATION_RESET_FEATURE))
      .toMatchObject({ origin: 'core', activation: ['component:SimulationReset'] });
    const plain = new Object3D(); plain.name = 'Plain';
    await viewer.loadModel('plain.glb', { data: await new GLTFExporter().parseAsync(plain, { binary: true }) as ArrayBuffer });
    expect(viewer.features.isActive(SIMULATION_RESET_FEATURE)).toBe(false);
    expect(viewer.getPlugin(SIMULATION_RESET_PLUGIN_ID)).toBeUndefined();
    await viewer.loadModel('reset-a.glb', { data: await resetFixtureGlb() });
    expect(viewer.features.isActive(SIMULATION_RESET_FEATURE)).toBe(true);
    expect(runtimeOf(viewer)!.instances).toHaveLength(1);
  });

  it('activates for deferred placements and pulses every placed instance after one reset', async () => {
    handle = await createTestViewer('webgl', { desRunner: false });
    const viewer = handle.viewer;
    const url = URL.createObjectURL(new Blob([await resetFixtureGlb({ extras: { MinInterval: 0 } })], { type: 'model/gltf-binary' }));
    urls.push(url);
    const layout = makeOuter('Layout', [
      { name: 'Cell_1', id: 'reset-placement', url, planner: true, assetId: 'cat:reset' },
      { name: 'Cell_2', id: 'reset-placement-2', url, planner: true, assetId: 'cat:reset' },
    ]);
    const bytes = await new GLTFExporter().parseAsync(layout, { binary: true }) as ArrayBuffer;
    await viewer.loadModel('layout.glb', { data: bytes });
    await viewer.whenSceneReady();
    expect(viewer.features.isActive(SIMULATION_RESET_FEATURE)).toBe(true);
    const components = [...getRegisteredSimulationResets()].filter((x) => x.scene === viewer.scene);
    expect(components).toHaveLength(2);
    const [c, other] = components;
    expect(c?.resetActive).toBe(true);
    expect(sameInstances(runtimeOf(viewer)!.instances, components)).toBe(true);
    const resets = countResets(viewer);
    const store = viewer.signalStore!;
    expect(other.resetAddress).not.toBe(c.resetAddress);
    expect(other.doneAddress).not.toBe(c.doneAddress);
    plcWriter(store).setByPath(c.resetAddress!, true);
    await flush();
    expect(resets.count).toBe(1);
    // Not asserted: whether the second placement's request signal follows the first (same asset,
    // same signal name) — that is placement signal scoping, not the Done rule under test here.
    for (const instance of components) {
      expect(runtimeOf(viewer)!.isPulsing(instance)).toBe(true);
      expect(store.getBoolByPath(instance.doneAddress!)).toBe(true);
    }
    resets.off();
  });

  it('loads through the embed facade using its lazy core component path', async () => {
    embed = new RVEmbedViewer({ width: 320, height: 200 });
    const result = await embed.loadModel('embed-reset.glb', await resetFixtureGlb());
    expect(lazyCoreComponentFeatures.pendingComponentTriggerTypes().has('SimulationReset')).toBe(false);
    const entry = result.registry.getAll('SimulationReset');
    expect(entry).toHaveLength(1);
  });
});

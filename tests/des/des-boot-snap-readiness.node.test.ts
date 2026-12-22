// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { createCoreViewer, loadResult } from '../helpers/core-toggle-viewer';
import { testAddressRegistry } from '../helpers/test-address-registry';
import { SnapPointPlugin } from '../../src/plugins/snap-point';
import { DESWorkspacePlugin } from '../../src/plugins/des/des-workspace-plugin';
import { DESRunner } from '../../src/plugins/des/des-runner';
import { getLastWireTopologyStats } from '../../src/plugins/des/des-scene-binding';
import { EventEmitter } from '../../src/core/rv-events';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { RunPreparationRegistry } from '../../src/core/rv-run-preparation-registry';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { AUTHORING_MODES } from '../../src/plugins/layout-planner/authoring-modes';
import { PathSnapSource } from '../../src/plugins/snap-point/path-snap-source';
import { SnapMarkerRenderer } from '../../src/plugins/snap-point/snap-marker-renderer';
import { acquireBindingConnectionRegistry, getConnectionRegistry } from '../../src/core/connect/rv-connection-registry';
import { getWiringSnapshot } from '../../src/core/connect/rv-wiring-explain';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { registerMaterialFlow, _resetMaterialFlowRegistry } from '../../src/core/material-flow/registry';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import type { LoadResult } from '../../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../../src/core/rv-viewer';

// Node tests exercise lifecycle and binding; marker textures and MU picking need a renderer.
vi.mock('../../src/plugins/snap-point/snap-marker-renderer', () => ({
  SnapMarkerRenderer: class {
    rebuild() {} refreshAll() {} setEnabled() {} setShowAllIdle() {} dispose() {}
  },
}));
vi.mock('../../src/core/engine/rv-mu-reconciler', () => ({
  MuReconciler: class { reconcile() {} disposeAll() {} },
}));

const flow: MaterialFlowDefinition = {
  type: 'BootConveyor', kind: 'conveyor', schema: {}, continuous: {}, des: {},
};
const cleanup: Array<() => void> = [];
beforeEach(() => { _resetMaterialFlowRegistry(); registerMaterialFlow(flow); });
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); vi.restoreAllMocks(); });

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** Repeated authored names in one GLB, made unique by the loader. */
function bootConveyor(i: number): Object3D {
  const root = new Object3D();
  root.name = `C${i}`;
  // Three-metre blocks keep the unconnected tail outside the distance fallback radius.
  root.position.x = 3 * i;
  root.userData.realvirtual = { BootConveyor: {} };
  for (const [name, x] of [['Snap-XN-conveyor', -1.5], ['Snap-XP-conveyor', 1.5]] as const) {
    const port = new Object3D();
    port.userData._rvOrigName = name;
    port.name = i ? `${name}_${i}` : name;
    port.position.x = x;
    root.add(port);
  }
  return root;
}

function harness(late = false) {
  const h = createCoreViewer();
  h.modes.register({ id: 'des', label: 'DES' });
  const scene = new Scene(), model = new Object3D();
  model.name = 'Hochregal'; scene.add(model);
  const ready = deferred();
  const events = new EventEmitter();
  const on = events.on.bind(events), emit = events.emit.bind(events);
  Object.assign(h.internals, {
    scene, currentModel: model, _pluginContext: { forPlugin: () => ({}) },
    on, emit, whenSceneReady: () => ready.promise, markRenderDirty() {},
  });
  const snap = new SnapPointPlugin();
  if (!late) h.viewer.use(snap, 'core');
  cleanup.push(() => snap.dispose());
  const host = {
    signalStore: new SignalStore(), registry: null, desAddresses: testAddressRegistry(scene),
    drives: [], on, contextMenu: new ContextMenuStore(),
    placements: { state: 'materializing' }, whenSceneReady: () => ready.promise,
    getPlugin: (id: string) => id === 'snap-point' ? snap : undefined,
  };
  const runner = new DESRunner({ subMode: 'animated' });
  cleanup.push(() => runner.dispose());
  const result = { ...loadResult(), root: model } as LoadResult;
  return { ...h, scene, model, ready, snap, host, runner, result, emit };
}

function expectChain(runner: DESRunner, headless: boolean) {
  expect(runner.liveInstances).toHaveLength(4);
  expect(runner.liveInstances.map(({ adapter }) => [adapter.node.name, adapter.nextComponents.map(c => c.node.name)]))
    .toEqual([['C0', ['C1']], ['C1', ['C2']], ['C2', ['C3']], ['C3', []]]);
  expect(getWiringSnapshot()!.links.map(link => link.via)).toEqual(['snap', 'snap', 'snap']);
  expect(getLastWireTopologyStats()).toMatchObject({ links: 3, distanceLinks: 0, headlessRegistry: headless });
}

describe('LOP #520: boot lifecycle before DES binding', () => {
  it.each([undefined, ['snap-point']])('replays the missed main-model scan, declaration %j', async declared => {
    const h = harness();
    h.result.modelConfig.plugins = declared;
    h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    const delivered = vi.spyOn(h.snap, 'onModelLoaded');
    await h.load(h.result);
    expect(h.modes.activeMode).toBeNull();
    expect(delivered).not.toHaveBeenCalled();
    expect(h.viewer.isPluginDisabled('snap-point')).toBe(true);
    expect(h.snap.getRegistry()!.size).toBe(0);
    // The gate contract is unchanged while the plugin's scan is pending.
    const pending = acquireBindingConnectionRegistry(h.host, h.model.children);
    expect(pending).toEqual({ registry: h.snap.getRegistry(), headless: false });
    h.modes.setMode('des');
    expect(delivered).toHaveBeenCalledExactlyOnceWith(h.result, h.viewer);
    expect(h.snap.getRegistry()!.size).toBe(0);
    const start = h.snap.whenReady().then(() => h.runner.start([], { root: h.scene, host: h.host }));
    expect(h.runner.liveInstances).toHaveLength(0);
    h.host.placements.state = 'idle';
    h.emit('placements-materialized', { aborted: false, materialized: 0 });
    h.ready.resolve(); await start;
    expect(h.snap.getRegistry()!.getAll().map(port => port.typeId)).toEqual(Array(8).fill('conveyor'));
    expectChain(h.runner, true);
    h.modes.setMode('hmi'); h.modes.setMode('des');
    expect(delivered).toHaveBeenCalledTimes(1);
  });

  it('preserves late planner placement owners and their live pairings', async () => {
    const h = harness();
    await h.load(h.result);
    h.modes.setMode('planner');
    const roots = [0, 1, 2, 3].map(bootConveyor);
    // The main model has loaded; library content arrives afterwards.
    for (const root of roots) {
      h.model.add(root); h.emit('layout-content-added', { root });
    }
    const live = h.snap.getRegistry()!;
    expect(live.size).toBe(8);
    expect(live.getAll().every(port => !port.pairedSnapId)).toBe(true);
    let started = false;
    const start = h.snap.whenReady().then(() => {
      started = true; h.runner.start([], { root: h.scene, host: h.host });
    });
    await Promise.resolve(); expect(started).toBe(false);
    h.emit('placements-materialized', { aborted: false, materialized: 4 });
    expect(live.getAll().filter(port => port.pairedSnapId)).toHaveLength(6);
    const version = live.version;
    h.host.placements.state = 'idle'; h.ready.resolve(); await start;
    expect(live.version).toBe(version);
    for (const root of roots) expect(live.getByOwnerRoot(root)).toHaveLength(2);
    expectChain(h.runner, false);
    expect(getWiringSnapshot()!.registry).toBe(live);
    expect(acquireBindingConnectionRegistry(h.host, roots)).toEqual({ registry: live, headless: false });
    // With no plugin exposed, an accidentally attached headless registry would become visible.
    const getPlugin = h.host.getPlugin;
    h.host.getPlugin = () => undefined;
    expect(getConnectionRegistry(h.host)).toBeNull();
    h.host.getPlugin = getPlugin;
  });

  it('delivers the current root to a plugin registered after model-loaded', async () => {
    const h = harness(true);
    h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    await h.load(h.result);
    h.viewer.use(h.snap, 'core');
    const delivered = vi.spyOn(h.snap, 'onModelLoaded');
    expect(h.viewer.isPluginDisabled('snap-point')).toBe(true);
    h.modes.setMode('des');
    expect(delivered).toHaveBeenCalledExactlyOnceWith(h.result, h.viewer);
    h.host.placements.state = 'idle'; h.ready.resolve(); await h.snap.whenReady();
    h.runner.start([], { root: h.scene, host: h.host });
    expectChain(h.runner, true);
  });

  it('allows an explicit synchronous rebind while placements are pending', async () => {
    const h = harness();
    h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    await h.load(h.result); h.modes.setMode('des');
    h.runner.start([], { root: h.scene, host: h.host });
    const clear = vi.spyOn(h.runner, 'clearMUs');
    expect(() => h.runner.rebindScene()).not.toThrow();
    expect(clear).toHaveBeenCalledOnce();
    expect(h.runner.liveInstances).toHaveLength(4);
    h.host.placements.state = 'idle'; h.ready.resolve(); await h.snap.whenReady();
  });

  it('cancels a pending plugin scan on clear and on disposal', async () => {
    const h = harness();
    h.model.add(bootConveyor(0));
    await h.load(h.result); h.modes.setMode('des');
    h.snap.onModelCleared!(); h.ready.resolve(); await h.snap.whenReady();
    expect(h.snap.getRegistry()!.size).toBe(0);
    expect(h.snap.isSceneReady()).toBe(true);
    h.snap.onModelLoaded(h.result); h.snap.dispose(); await h.snap.whenReady();
    expect(h.snap.getRegistry()).toBeNull();
  });

  it('the workspace enters DES synchronously while the plugin scan is pending', async () => {
    const h = harness();
    await h.load(h.result); h.modes.setMode('des');
    const workspace = new DESWorkspacePlugin(), setMode = vi.fn();
    const viewer = {
      ...h.host, modes: { activeMode: 'des' },
      simulationKernel: { hasDesRunner: () => true, setMode }, runtime: { invalidateModeRequest() {} },
    } as unknown as RVViewer;
    workspace.onModelLoaded(h.result, viewer);
    expect(h.snap.isSceneReady()).toBe(false);
    expect(setMode).toHaveBeenCalledExactlyOnceWith('des');
    h.host.placements.state = 'idle'; h.ready.resolve(); await h.snap.whenReady();
    expect(setMode).toHaveBeenCalledOnce();
    workspace.onModeDeactivate('des', viewer);
    expect(setMode).toHaveBeenLastCalledWith('continuous');
  });
});

describe('LOP #520 review: model cleanup and failed scans', () => {
  it('clears document A outside the snap modes, keeping B placement owners outside its main root', async () => {
    const h = harness();
    h.modes.register({ id: 'viewer', label: 'Viewer' }); h.modes.setMode('viewer');
    const deliveredClear = vi.spyOn(h.snap, 'onModelCleared');
    const pathClear = vi.spyOn(PathSnapSource.prototype, 'clear');
    const pathSync = vi.spyOn(PathSnapSource.prototype, 'syncAll');
    await h.load(h.result);
    const a = [bootConveyor(0), bootConveyor(1)];
    // Planner roots may be scene siblings of the main model, including outside our modes.
    h.scene.add(...a);
    for (const root of a) h.emit('layout-content-added', { root });
    h.emit('placements-materialized', { aborted: false, materialized: 2 });
    const registry = h.snap.getRegistry()!;
    expect(registry.getAll().filter(port => port.pairedSnapId)).toHaveLength(2);
    const oldIds = new Set(registry.getAll().map(port => port.id));
    h.clear();
    expect(deliveredClear).not.toHaveBeenCalled();
    h.scene.remove(h.model, ...a); h.emit('model-cleared');
    expect(deliveredClear).toHaveBeenCalledOnce();
    expect(pathClear).toHaveBeenCalledOnce();
    expect(registry.size).toBe(0);

    const bModel = new Object3D(); h.scene.add(bModel);
    const bResult = { ...loadResult(), root: bModel } as LoadResult;
    Object.assign(h.internals, { currentModel: bModel });
    await h.load(bResult);
    const b = [bootConveyor(0), bootConveyor(1)]; h.scene.add(...b);
    for (const root of b) h.emit('layout-content-added', { root });
    h.emit('placements-materialized', { aborted: false, materialized: 2 });
    const currentPorts = [...registry.getAll()];
    h.modes.setMode('hmi');
    expect(h.snap.isSceneReady()).toBe(false);
    h.host.placements.state = 'idle'; h.ready.resolve(); await h.snap.whenReady();
    expect(registry.getAll()).toEqual(currentPorts);
    expect(pathSync).toHaveBeenCalledOnce();
    for (const root of b) expect(registry.getByOwnerRoot(root)).toHaveLength(2);
    expect(registry.getAll().filter(port => port.pairedSnapId)).toHaveLength(2);
    for (const port of registry.getAll()) {
      expect(oldIds.has(port.id)).toBe(false);
      if (port.pairedSnapId) {
        expect(oldIds.has(port.pairedSnapId)).toBe(false);
        expect(b).toContain(registry.getById(port.pairedSnapId)!.ownerRoot);
      }
    }
  });

  it.each(['scene-ready', 'scan', 'pairings', 'markers'] as const)('releases readiness and reports %s failure once', async failure => {
    const h = harness(); h.model.add(bootConveyor(0));
    const error = new Error(`${failure} failed`), report = vi.spyOn(console, 'error').mockImplementation(() => {});
    await h.load(h.result); h.modes.setMode('des');
    if (failure === 'scene-ready') h.ready.reject(error);
    else {
      if (failure === 'scan') vi.spyOn(h.model, 'traverse').mockImplementationOnce(() => { throw error; });
      if (failure === 'pairings') vi.spyOn(h.snap, 'rebuildPairings').mockImplementationOnce(() => { throw error; });
      if (failure === 'markers') vi.spyOn(SnapMarkerRenderer.prototype, 'rebuild').mockImplementationOnce(() => { throw error; });
      h.ready.resolve();
    }
    await expect(h.snap.whenReady()).resolves.toBeUndefined();
    expect(h.snap.isSceneReady()).toBe(true);
    expect(report).toHaveBeenCalledExactlyOnceWith('[snap-point] Scene scan failed:', error);
    h.host.placements.state = 'idle';
    expect(() => h.runner.start([], { root: h.scene, host: h.host })).not.toThrow();
    expect(h.runner.liveInstances).toHaveLength(1);
  });

  it('an obsolete scan finishing cannot open a newer generation', async () => {
    const h = harness();
    await h.load(h.result); h.modes.setMode('des');
    const old = h.snap.whenReady(), next = deferred();
    // Let the first scan capture its scene gate before replacing it.
    await Promise.resolve();
    Object.assign(h.internals, { whenSceneReady: () => next.promise });
    h.snap.onModelLoaded(h.result);
    h.ready.resolve(); await old;
    expect(h.snap.isSceneReady()).toBe(false);
    next.resolve(); await h.snap.whenReady();
    expect(h.snap.isSceneReady()).toBe(true);
  });
});

/** Wire the real debt listeners and kernel, with the viewer as the binding host. */
function debtKernel(h: ReturnType<typeof harness>) {
  Object.assign(h.host.placements, { progress: { total: 4 } });
  Object.assign(h.internals, h.host, {
    transportManager: { mus: [], update() {}, reset() {} }, behaviors: { tick() {} },
    _sceneGeneration: 0, _loadGeneration: 1, _seDepth: 0,
  });
  h.viewer['_getKernel']()!.dispose();
  const topology = { root: h.scene, host: h.viewer, sceneGeneration: () => h.viewer.sceneGeneration };
  const kernel = new SimulationKernel({
    continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
    topology, desRunnerFactory: () => h.runner,
  });
  Object.assign(h.internals, { _kernel: kernel });
  cleanup.push(() => kernel.dispose());
  return { kernel, topology };
}

// Promise turns only: no clocks or polling, including jobs scheduled by readiness observers.
async function flushDebt(h: ReturnType<typeof harness>) {
  await h.snap.whenReady();
  await Promise.resolve(); await Promise.resolve();
}

describe('LOP #520 review: pending DES binding', () => {
  it('redeems a scan during a running run by rebinding and restarting exactly once', async () => {
    registerMaterialFlow({ ...flow, type: 'RunningBootConveyor', des: {
      onGenerate(self) { self.in(2, 'ProcessComplete'); self.in(10, 'ProcessComplete'); },
      onProcessComplete() {},
    } });
    const h = harness(); h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    for (const root of h.model.children) root.userData.realvirtual = { RunningBootConveyor: {} };
    const { kernel } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des'); kernel.setMode('des');
    expect(h.runner.step()).toBe(true);
    expect(h.runner.simTime).toBe(2);
    expect(h.runner.eventStats()).toMatchObject({ processed: 1, pending: 7 });
    expect(h.runner.runComplete).toBeNull(); expect(h.runner.paused).toBe(false);
    const instances = [...h.runner.liveInstances], clear = vi.spyOn(h.runner, 'clearMUs');
    const rebind = vi.spyOn(h.runner, 'rebindScene');
    const restarted = vi.fn(); h.viewer.on('simulation-run-started', restarted);
    for (const root of h.model.children) h.emit('layout-content-added', { root });
    h.host.placements.state = 'idle';
    h.emit('placements-state-changed', { state: 'idle' });
    h.emit('placements-materialized', { aborted: false, materialized: 4 });
    await Promise.resolve();
    expect(rebind).not.toHaveBeenCalled(); expect(h.runner.simTime).toBe(2);
    h.ready.resolve(); await flushDebt(h);
    // Existing plan-687 rule on origin/main: placement debt restarts a running run at t=0.
    expect(rebind).toHaveBeenCalledOnce(); expect(clear).toHaveBeenCalledOnce();
    expect(restarted).toHaveBeenCalledOnce();
    expect(h.runner.simTime).toBe(0);
    expect(h.runner.eventStats()).toMatchObject({ processed: 0, pending: 8, nextEventTime: 2 });
    expect(h.runner.liveInstances[0]).not.toBe(instances[0]);
    expect(h.runner.boundSceneGeneration).toBe(h.viewer.sceneGeneration);
    expectChain(h.runner, false);
    h.emit('placements-state-changed', { state: 'idle' });
    h.emit('placements-materialized', { aborted: false, materialized: 4 }); await flushDebt(h);
    expect(rebind).toHaveBeenCalledOnce(); expect(restarted).toHaveBeenCalledOnce();
  });

  it.each([false, true])('user-disable releases a pending scan and its debt; placement change: %s', async changed => {
    const h = harness(); h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    const { kernel } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des'); kernel.setMode('des');
    if (changed) for (const root of h.model.children) h.emit('layout-content-added', { root });
    h.host.placements.state = 'idle';
    h.emit('placements-materialized', { aborted: false, materialized: 4 });
    const controller = h.viewer['_simulationController'], scan = h.snap.whenReady();
    expect(controller['_desScanWait']?.ready).toBe(scan);
    const rebind = vi.spyOn(h.runner, 'rebindScene');
    h.viewer.setPluginUserEnabled('snap-point', false);
    // The scene gate remains pending: cancellation itself must release readiness.
    await expect(scan).resolves.toBeUndefined(); await flushDebt(h);
    expect(h.snap.isSceneReady()).toBe(true);
    expect(controller['_desScanWait']).toBeNull();
    expect(h.viewer['_takeDesRebindDue']()).toBe(false);
    expect(rebind).toHaveBeenCalledTimes(changed ? 1 : 0);
    kernel.setMode('continuous');
    const later = bootConveyor(4); h.model.add(later); h.emit('layout-content-added', { root: later });
    expect(() => kernel.setMode('des')).not.toThrow();
    expect(h.runner.liveInstances).toHaveLength(5);
    expect(h.runner.boundSceneGeneration).toBe(h.viewer.sceneGeneration);
    expect(h.runner.pendingSceneScan()).toBeNull();
  });

  it('drops every scan wait on document change even when the old scene gate never settles', async () => {
    const h = harness(); h.model.add(bootConveyor(0));
    const { kernel } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des'); kernel.setMode('des');
    h.emit('layout-content-added', { root: h.model.children[0] });
    h.host.placements.state = 'idle';
    h.emit('placements-materialized', { aborted: false, materialized: 1 });
    const controller = h.viewer['_simulationController'], scan = h.snap.whenReady();
    expect(controller['_desScanWait']?.ready).toBe(scan);
    const gateSettled = vi.fn(); void h.ready.promise.then(gateSettled);
    const rebind = vi.spyOn(h.runner, 'rebindScene');
    h.clear(); h.emit('model-cleared');
    h.scene.remove(h.model);
    Object.assign(h.internals, { currentModel: null, _loadGeneration: 2 });
    expect(controller['_desScanWait']).toBeNull();
    expect(controller['_desRebindPending']).toBeNull();
    expect(h.snap['scanRoot']).toBeNull();
    expect(h.viewer['_takeDesRebindDue']()).toBe(false);
    await scan; await Promise.resolve(); await Promise.resolve();
    const next = new Object3D(); h.scene.add(next);
    Object.assign(h.internals, { currentModel: next });
    h.emit('placements-state-changed', { state: 'idle' });
    await Promise.resolve(); await Promise.resolve();
    expect(gateSettled).not.toHaveBeenCalled(); expect(rebind).not.toHaveBeenCalled();
    expect(controller['_desScanWait']).toBeNull();
    expect(h.viewer['_takeDesRebindDue']()).toBe(false);
  });

  it.each(['runner', 'kernel'] as const)('allows a %s start and corrects the early binding once after the scan', async path => {
    const h = harness(); h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    const { kernel, topology } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des');
    const commands = new CommandRegistry();
    const impl = { enabled: () => true as const, run: () => {
      kernel.setMode('des');
      if (path === 'runner') h.runner.start([], topology);
    } };
    commands.register({ id: 'test.des.start', label: 'Start DES', scope: 'none', readOnly: true,
      available: true, unavailableReason: '', argsSchema: {}, eagerImpl: impl, impl: async () => impl });
    expect(await commands.execute('test.des.start', {}, { viewer: h.viewer, origin: 'mcp' })).toMatchObject({ ok: true });
    expect(kernel.mode).toBe('des');
    expect(h.runner.hasSceneBinding).toBe(true);
    expect(h.runner.liveInstances).toHaveLength(4);
    expect(h.snap.isSceneReady()).toBe(false);
    const rebind = vi.spyOn(h.runner, 'rebindScene');
    // A reset of the early binding remains synchronous too.
    expect(() => kernel.reset()).not.toThrow();
    h.host.placements.state = 'idle';
    h.emit('placements-materialized', { aborted: false, materialized: 0 });
    expect(rebind).not.toHaveBeenCalled();
    h.ready.resolve(); await flushDebt(h);
    expect(rebind).toHaveBeenCalledOnce();
    expect(h.runner.boundSceneGeneration).toBe(h.viewer.sceneGeneration);
    expectChain(h.runner, true);
    h.emit('placements-state-changed', { state: 'idle' }); await flushDebt(h);
    expect(rebind).toHaveBeenCalledOnce();
  });

  it('placements-materialized delivers all listeners and rebinds once against the complete registry', async () => {
    const h = harness(); h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    const { kernel } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des'); kernel.setMode('des');
    const instances = [...h.runner.liveInstances], clear = vi.spyOn(h.runner, 'clearMUs');
    const original = h.runner.rebindScene.bind(h.runner);
    const rebind = vi.spyOn(h.runner, 'rebindScene').mockImplementation(() => {
      expect(h.snap.isSceneReady()).toBe(true);
      expect(h.snap.getRegistry()!.size).toBe(8);
      original();
    });
    const otherListener = vi.fn(); h.viewer.on('placements-materialized', otherListener);
    for (const root of h.model.children) h.emit('layout-content-added', { root });
    h.host.placements.state = 'idle';
    h.emit('placements-state-changed', { state: 'idle' });
    const settled = { aborted: false, materialized: 4 };
    expect(() => h.emit('placements-materialized', settled)).not.toThrow();
    expect(otherListener).toHaveBeenCalledExactlyOnceWith(settled);
    await Promise.resolve();
    expect(clear).not.toHaveBeenCalled(); expect(rebind).not.toHaveBeenCalled();
    expect(h.runner.liveInstances).toEqual(instances);
    h.ready.resolve(); await flushDebt(h);
    expect(clear).toHaveBeenCalledOnce(); expect(rebind).toHaveBeenCalledOnce();
    expect(h.runner.boundSceneGeneration).toBe(h.viewer.sceneGeneration);
    h.emit('placements-materialized', settled);
    h.emit('placements-state-changed', { state: 'idle' }); await flushDebt(h);
    expect(rebind).toHaveBeenCalledOnce();
    expectChain(h.runner, false);
  });

  it('a scan completed before binding creates no extra rebind debt', async () => {
    const h = harness(); h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    const { kernel } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des');
    h.host.placements.state = 'idle'; h.ready.resolve(); await flushDebt(h);
    kernel.setMode('des');
    const rebind = vi.spyOn(h.runner, 'rebindScene');
    h.emit('placements-materialized', { aborted: false, materialized: 4 }); await flushDebt(h);
    expect(rebind).not.toHaveBeenCalled(); expectChain(h.runner, true);
  });

  it('scan debt keeps the existing guard against rebinding during run preparation', async () => {
    const h = harness(); h.model.add(...[0, 1, 2, 3].map(bootConveyor));
    const { kernel, topology } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des'); kernel.setMode('des');
    const instances = [...h.runner.liveInstances], clear = vi.spyOn(h.runner, 'clearMUs');
    const registry = new RunPreparationRegistry();
    const leave = registry.beginPreparation();
    // The same shared guard is consulted by the ordinary debt delivery.
    Object.assign(topology, { runHooks: { registry, pending: new Map() } });
    const jobs: Array<() => void> = [];
    vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(job => { jobs.push(job); });
    h.host.placements.state = 'idle'; h.ready.resolve(); await flushDebt(h);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toThrow('during run preparation');
    expect(clear).not.toHaveBeenCalled(); expect(h.runner.liveInstances).toEqual(instances);
    leave();
  });

  it('a document change lapses the deferred scan debt', async () => {
    const h = harness(); h.model.add(bootConveyor(0));
    const { kernel } = debtKernel(h);
    await h.load(h.result); h.modes.setMode('des'); kernel.setMode('des');
    h.host.placements.state = 'idle';
    h.emit('placements-materialized', { aborted: false, materialized: 4 });
    const rebind = vi.spyOn(h.runner, 'rebindScene');
    h.clear(); h.emit('model-cleared');
    h.internals._loadGeneration = 2;
    h.ready.resolve(); await flushDebt(h);
    expect(rebind).not.toHaveBeenCalled();
    expect(h.viewer['_takeDesRebindDue']()).toBe(false);
  });
});

describe('LOP #520 review: layout-planner authoring-mode lifecycle', () => {
  // This checks host delivery with the planner's real mode declaration, not its renderer/UI init.
  it.each([false, true])('delivers once with DES already active at load: %s', async activeAtLoad => {
    const h = createCoreViewer(); h.modes.register({ id: 'des', label: 'DES' });
    const onModelLoaded = vi.fn();
    h.viewer.use({ id: 'layout-planner', modes: [...AUTHORING_MODES], onModelLoaded }, 'core');
    if (activeAtLoad) h.modes.setMode('des');
    const result = loadResult(); await h.load(result);
    expect(onModelLoaded).toHaveBeenCalledTimes(activeAtLoad ? 1 : 0);
    if (!activeAtLoad) h.modes.setMode('des');
    expect(onModelLoaded).toHaveBeenCalledExactlyOnceWith(result, h.viewer);
    h.modes.setMode('hmi'); h.modes.setMode('des');
    expect(onModelLoaded).toHaveBeenCalledOnce();
  });
});

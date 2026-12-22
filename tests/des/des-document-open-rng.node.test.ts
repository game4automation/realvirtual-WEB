// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** LOP #524: early DES bind -> snap correction rebind -> load-time reset. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { createCoreViewer, loadResult } from '../helpers/core-toggle-viewer';
import { EventEmitter } from '../../src/core/rv-events';
import { CoreSubsystems } from '../../src/core/engine/rv-core-subsystems';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { SnapPointRegistry } from '../../src/core/engine/rv-snap-point-registry';
import { ContextMenuStore } from '../../src/core/hmi/context-menu-store';
import { setNodeId, getNodeId } from '../../src/core/engine/rv-node-id';
import { registerMaterialFlow, _resetMaterialFlowRegistry } from '../../src/core/material-flow/registry';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { DESRunner } from '../../src/plugins/des/des-runner';
import { DESWorkspacePlugin } from '../../src/plugins/des/des-workspace-plugin';
import { DESManager } from '../../src/plugins/des/rv-des-manager';
import { ACTION_INDEX, registerAction } from '../../src/plugins/des/rv-des-named-actions';
import { clearProblemsOfCode, getProblems, subscribeProblems } from '../../src/core/hmi/problems-store';

const NODE_ID = 'fa8c16cc-b27b-4030-a7ea-c26611a975f5';
const ID = `#${NODE_ID}@Conveyor`;
const replayAction = ACTION_INDEX.get('Test524.ResetReplay') ?? registerAction('Test524.ResetReplay', context => {
  (context.data as () => void)();
}, 'non-persistent');
const flow: MaterialFlowDefinition = {
  type: 'Conveyor', kind: 'conveyor', schema: {}, continuous: {},
  des: { onGenerate(self) { self.in(2, 'ProcessComplete'); }, onProcessComplete() {} },
};
const cleanups: Array<() => void> = [];
beforeEach(() => { _resetMaterialFlowRegistry(); registerMaterialFlow(flow); clearProblemsOfCode('des-start-failed'); });
afterEach(() => {
  try { cleanups.splice(0).reverse().forEach(off => off()); }
  finally { vi.restoreAllMocks(); clearProblemsOfCode('des-start-failed'); }
});

function harness() {
  const generate = vi.spyOn(flow.des!, 'onGenerate');
  const h = createCoreViewer(), scene = new Scene(), events = new EventEmitter();
  const on = events.on.bind(events);
  const trace: string[] = [], replayed: number[] = [];
  let runner: DESRunner, start: () => void;
  let queueOnReplay = false, scanReady = false;
  const scanListeners = new Set<() => void>(), snaps = new SnapPointRegistry();
  // Only the plugin's readiness boundary is driven manually. Binding, its scan
  // subscription, viewer debt coalescing, kernel and runner are production code.
  const snapPlugin = {
    getRegistry: () => snaps,
    isSceneReady: () => scanReady,
    onSceneReady(cb: () => void) { scanListeners.add(cb); return () => { scanListeners.delete(cb); }; },
  };
  const emit = (event: string, data?: unknown) => { trace.push(event); events.emit(event, data); };
  const signalReapply = new SignalReapplyRegistry();
  signalReapply.register('Test524.Run', () => {
    const adapter = runner.liveInstances[0]?.adapter;
    if (!queueOnReplay || !adapter) return;
    runner.getManager().scheduleEventByIndex(1, replayAction, adapter.entityId, -1, 0, () => {
      expect(runner.getManager().getComponentByEntityId(adapter.entityId)).toBe(adapter);
      replayed.push(runner.simTime);
    });
  });
  Object.assign(h.internals, {
    scene, on, emit, signalStore: new SignalStore(), signalReapply, registry: null,
    getPlugin: (id: string) => id === 'snap-point' ? snapPlugin : undefined,
    desAddresses: { getAddressForNode: (node: Object3D) => getNodeId(node) ? `#${getNodeId(node)}` : null },
    contextMenu: new ContextMenuStore(), transportManager: { mus: [], update() {}, reset() {} },
    behaviors: { tick() {} }, placements: { state: 'idle', progress: { total: 0 } },
    runtime: { invalidateModeRequest() {} }, _sceneGeneration: 0, _loadGeneration: 0, _seDepth: 0,
    blockageWatch: { reset() {} }, dropManager: { reset() {} },
  });
  const core = new CoreSubsystems({
    isConnected: false, playback: null, logicEngine: null, ikPaths: [], replayRecordings: [], drives: [],
    transportManager: null, tankFillManager: null, pipeFlowManager: null, lampManager: null,
    energyChainManager: null, collisionManager: null, gizmoManager: { tick: () => false },
    signalReapply, markRenderDirty() {}, markShadowsDirty() {},
  });
  h.viewer.setDesRunnerFactory((defs, topology) => {
    const created = new DESRunner({ core, subMode: 'step', durationSeconds: 5 });
    created.setRngVersion(2);
    runner = created;
    start = () => created.start(defs, topology);
    return created;
  });
  cleanups.push(() => { h.viewer['_kernel']?.dispose(); core.dispose(); events.removeAllListeners(); });
  const workspace = new DESWorkspacePlugin();
  function assertStartedSince(before: number, queued = queueOnReplay ? 2 : 1) {
    const calls = generate.mock.calls.slice(before);
    expect(calls).toHaveLength(runner.liveInstances.length);
    for (const instance of runner.liveInstances) {
      expect(calls.filter(([self]) => self === instance.self)).toHaveLength(1);
    }
    expect(runner.getManager().queuedEventCount).toBe(queued);
    expect(runner.getManager().getEventQueueSnapshot().filter(e => e.actionName === 'MF.Conveyor.ProcessComplete')).toHaveLength(1);
  }
  function expectStart(operation: () => void) {
    const before = generate.mock.calls.length;
    operation();
    assertStartedSince(before);
  }
  function open(mode: 'des' | 'hmi' = 'des') {
    scanReady = false;
    h.internals['_loadGeneration'] = Number(h.internals['_loadGeneration']) + 1;
    const model = new Object3D(), conveyor = new Object3D(), generated = new Object3D();
    model.name = 'Document'; conveyor.name = 'Einlauf_1'; generated.name = '_Shape';
    setNodeId(conveyor, NODE_ID); conveyor.userData.realvirtual.Conveyor = {};
    setNodeId(generated, '039f3a0d-e083-47e0-8a41-157635d36305');
    conveyor.add(generated); model.add(conveyor); scene.add(model);
    Object.assign(h.internals, { currentModel: model });
    const kernel = h.viewer.simulationKernel!;
    // Keep this document's handles after the next kernel invokes the factory.
    // HMI opens capture them only when they first enter DES.
    let documentRunner: DESRunner, documentStart: () => void;
    const bindDocument = (operation: () => void) => {
      expectStart(operation);
      documentRunner = runner; documentStart = start;
    };
    const enterDes = () => bindDocument(() => kernel.setMode('des'));
    if (mode === 'des') {
      bindDocument(() => workspace.onModelLoaded(loadResult(), h.viewer)); // early kernel-switch bind
      expect(kernel.mode).toBe('des');
      expect(runner!.liveInstances.map(i => i.desId)).toEqual([ID]);
    } else expect(kernel.mode).toBe('continuous');
    emit('model-loaded', { result: loadResult() });
    emit('placements-materialized', { aborted: false, total: 0, materialized: 0, missing: 0 });
    return { model, kernel, get runner() { return documentRunner; }, get start() { return documentStart; }, enterDes,
      finish: () => emit('scene-loaded', { scene: {} as never }) };
  }
  function clear(model: Object3D) {
    h.viewer['_kernel']!.dispose();
    Object.assign(h.internals, { _kernel: null, currentModel: null });
    model.removeFromParent(); emit('model-cleared');
  }
  async function completeScan() {
    const before = generate.mock.calls.length;
    scanReady = true;
    // watchDesSceneScan emits des-scene-binding-invalidated, whose real viewer
    // handler queues ONE correction rebind. No fabricated rebind call or timer.
    for (const cb of scanListeners) cb();
    await Promise.resolve();
    if (generate.mock.calls.length > before) assertStartedSince(before);
  }
  return {
    open, clear, completeScan, replayed, trace, expectStart, generate,
    queueOnReplay: () => { queueOnReplay = true; },
    removeListeners: () => events.removeAllListeners(),
  };
}

describe('LOP #524: document open in DES', () => {
  it('installs the load-time reset listener once across document kernels and releases it with viewer listeners', () => {
    const h = harness(), first = h.open();
    const oldReset = vi.spyOn(first.kernel, 'reset');
    h.clear(first.model);
    const next = h.open(), reset = vi.spyOn(next.kernel, 'reset');
    h.expectStart(next.finish);
    expect(reset).toHaveBeenCalledOnce();
    expect(oldReset).not.toHaveBeenCalled();
    // RVViewer.dispose ends by removing all of its EventEmitter listeners.
    h.removeListeners(); next.finish();
    expect(reset).toHaveBeenCalledOnce();
  });

  it('reuses the correction binding on scene-loaded reset with pre-start owner work', async () => {
    const h = harness(), first = h.open();
    await h.completeScan();
    const previousRunner = first.runner, previousManager = previousRunner.getManager();
    const previous = first.runner.liveInstances[0].adapter;
    const previousAttach = vi.spyOn(previous, 'attachManager');
    const registrations = vi.spyOn(DESManager.prototype, 'registerComponent');
    h.trace.length = 0;
    h.clear(first.model);
    const next = h.open();
    expect(next.runner).not.toBe(first.runner);
    expect(first.runner).toBe(previousRunner);
    expect(previousRunner.liveInstances).toHaveLength(0);
    expect(previousManager.componentCount).toBe(0);
    const early = next.runner.liveInstances[0].adapter;
    const manager = next.runner.getManager();
    expect(manager).not.toBe(previousManager);
    expect(manager.componentCount).toBe(1);
    expect(registrations.mock.calls.map(([adapter]) => adapter)).toEqual([early]);
    expect(manager.getComponentByEntityId(early.entityId)).toBe(early);
    expect(manager.nextModelEventTime).toBe(2);
    const rebind = vi.spyOn(next.kernel, 'rebindScene');
    await h.completeScan();
    expect(rebind).toHaveBeenCalledOnce();
    const rebound = next.runner.liveInstances[0].adapter;
    expect(rebound).not.toBe(early);
    expect(rebound.node).toBe(early.node);
    expect(rebound.desId).toBe(ID);
    expect(next.runner.liveInstances).toHaveLength(1);
    expect(manager.componentCount).toBe(1);
    expect(manager.getComponentByEntityId(0)).toBe(rebound);
    expect(registrations.mock.calls.map(([adapter]) => adapter)).toEqual([early, rebound]);
    // The correction start follows the measured load order. The subsequent
    // scene-loaded reset clears its material queue before replaying owner work.
    expect(h.trace.filter(e => e !== 'simulation-run-started')).toEqual([
      'model-cleared', 'simulation-mode-changed', 'model-loaded',
      'placements-materialized', 'des-scene-binding-invalidated',
    ]);
    const stream = rebound.rngFor('document-open');
    expect(manager.nextModelEventTime).toBe(2); // material work from the correction start
    h.queueOnReplay();
    const start = next.runner.start.bind(next.runner);
    const preStartQueues: ReturnType<DESManager['getEventQueueSnapshot']>[] = [];
    vi.spyOn(next.runner, 'start').mockImplementation((defs, topology) => {
      preStartQueues.push(manager.getEventQueueSnapshot());
      start(defs, topology);
    });
    h.expectStart(next.finish); // viewer -> kernel.reset -> runner.reset -> start
    expect(h.trace.filter(e => e !== 'simulation-run-started')).toEqual([
      'model-cleared', 'simulation-mode-changed', 'model-loaded',
      'placements-materialized', 'des-scene-binding-invalidated', 'scene-loaded',
    ]);
    expect(preStartQueues.map(queue => queue.map(e => [e.actionName, e.time]))).toEqual([
      [['Test524.ResetReplay', 1]], // reset cleared the correction start's material work
    ]);
    expect(manager.getEventQueueSnapshot().map(e => [e.actionName, e.time])).toEqual([
      ['Test524.ResetReplay', 1], ['MF.Conveyor.ProcessComplete', 2],
    ]);
    expect(next.runner.liveInstances[0].adapter).toBe(rebound);
    expect(manager.componentCount).toBe(1);
    expect(manager.getComponentByEntityId(rebound.entityId)).toBe(rebound);
    expect(rebound.rngFor('document-open')).toBe(stream);
    expect(registrations.mock.calls.map(([adapter]) => adapter)).toEqual([early, rebound]);
    expect(previousAttach).not.toHaveBeenCalled();
    await expect(next.runner.runFastForward({ untilSimTime: 2 })).resolves.toBe(true);
    expect(next.runner.simTime).toBe(2);
    expect(h.replayed).toEqual([1]);
    expect(manager.totalEventsProcessed).toBe(2);
    expect(getProblems().filter(p => p.code === 'des-start-failed')).toEqual([]);
  });

  it.each([false, true])('opens and runs without a user reset; pre-start owner work: %s', async queued => {
    const h = harness(), first = h.open();
    h.clear(first.model);
    const next = h.open();
    const adapter = next.runner.liveInstances[0].adapter;
    const stream = adapter.rngFor('document-open');
    // Use a real signal-reapply slot: DESRunner installs its own core reset
    // hook, replacing the round-one test's fake resetCycleParticipants callback.
    if (queued) h.queueOnReplay();
    h.expectStart(next.finish);
    expect(next.runner.liveInstances).toHaveLength(1);
    expect(next.runner.getManager().componentCount).toBe(1);
    expect(adapter.rngFor('document-open')).toBe(stream);
    await expect(next.runner.runFastForward({ untilSimTime: 2 })).resolves.toBe(true);
    expect(next.runner.simTime).toBe(2);
    expect(h.replayed).toEqual(queued ? [1] : []);
    expect(next.runner.getManager().totalEventsProcessed).toBe(queued ? 2 : 1);
  });

  it.each(['tick', 'step'] as const)('reports the original startup failure once through %s and releases partial work', async driver => {
    const originalGenerate = flow.des!.onGenerate!;
    const h = harness(), doc = h.open();
    const failure = new Error('material startup failed');
    const generate = vi.spyOn(flow.des!, 'onGenerate').mockImplementation(self => {
      self.in(2, 'ProcessComplete');
      throw failure;
    });
    expect(doc.finish).toThrow('material startup failed');
    expect(doc.runner.getManager().nextModelEventTime).toBe(Infinity);
    expect(doc.runner.getManager().componentCount).toBe(0);
    expect(doc.runner.lifecycleState).not.toBe('bound');
    await expect(doc.runner.runFastForward({ untilSimTime: 2 })).rejects.toBe(failure);
    const notifications = vi.fn(), off = subscribeProblems(notifications);
    try {
      for (let i = 0; i < 3; i++) {
        if (driver === 'tick') doc.runner.tick(1 / 60);
        else expect(doc.runner.step()).toBe(false);
      }
      expect(notifications).toHaveBeenCalledOnce();
      expect(getProblems().filter(p => p.code === 'des-start-failed').map(p => p.detail)).toEqual([String(failure)]);
    } finally { off(); }
    generate.mockImplementation(originalGenerate);
    h.expectStart(() => doc.kernel.reset());
    expect(getProblems().filter(p => p.code === 'des-start-failed')).toEqual([]);
    await expect(doc.runner.runFastForward({ untilSimTime: 2 })).resolves.toBe(true);
  });

  it.each(['successful-start', 'dispose', 'model-clear', 'leave-des'] as const)('retires a startup problem on %s', operation => {
    const originalGenerate = flow.des!.onGenerate!;
    const h = harness(), doc = h.open();
    const failure = new Error('material startup failed');
    const generate = vi.spyOn(flow.des!, 'onGenerate').mockImplementation(() => { throw failure; });
    expect(doc.finish).toThrow(failure);
    doc.runner.tick(1 / 60);
    expect(getProblems().filter(p => p.code === 'des-start-failed').map(p => p.detail)).toEqual([String(failure)]);
    generate.mockImplementation(originalGenerate);
    switch (operation) {
      case 'successful-start': h.expectStart(() => doc.kernel.reset()); break;
      case 'dispose': doc.runner.dispose(); break;
      case 'model-clear': h.clear(doc.model); break;
      case 'leave-des': doc.kernel.setMode('continuous'); expect(doc.kernel.mode).toBe('continuous'); break;
    }
    expect(getProblems().filter(p => p.code === 'des-start-failed')).toEqual([]);
  });

  it.each([false, true])('accepts a prestarted factory runner and restarts after three mode switches; queued: %s', async queued => {
    const registrations = vi.spyOn(DESManager.prototype, 'registerComponent');
    const errors = vi.spyOn(console, 'error');
    const observe = (runner: DESRunner) => ({
      time: runner.simTime, processed: runner.getManager().totalEventsProcessed,
      instances: runner.liveInstances.map(({ adapter }) => ({
        id: adapter.entityId, desId: adapter.desId,
        draws: Array.from({ length: 8 }, () => adapter.rngFor('document-open')!.next()),
        defaultDraws: Array.from({ length: 8 }, () => adapter.rng!.next()),
      })),
      queue: runner.getManager().getEventQueueSnapshot().map(({ time, actionName, componentPath }) =>
        ({ time, actionName, componentPath })),
    });
    const fresh = harness().open(), expected = observe(fresh.runner);
    await expect(fresh.runner.runFastForward({ untilSimTime: 2 })).resolves.toBe(true);
    const completed = { time: fresh.runner.simTime, processed: fresh.runner.getManager().totalEventsProcessed };
    const h = harness(), doc = h.open(), runner = doc.runner, manager = runner.getManager();
    const adapters = runner.liveInstances.map(({ adapter }) => adapter);
    const assertRegistrations = () => {
      expect(runner.liveInstances.map(({ adapter }) => adapter)).toEqual(adapters);
      expect(manager.componentCount).toBe(adapters.length);
      for (const adapter of adapters) {
        expect(registrations.mock.calls.filter(([component]) => component === adapter)).toHaveLength(1);
        expect(manager.getComponentByEntityId(adapter.entityId)).toBe(adapter);
      }
    };
    if (!queued) await expect(runner.runFastForward({ untilSimTime: 2 })).resolves.toBe(true);
    expect(manager.nextModelEventTime).toBe(queued ? 2 : Infinity);
    observe(runner); // Consume both streams before the kernel starts the runner again.
    const retainedQueue = manager.getEventQueueSnapshot(), kicks = h.generate.mock.calls.length;
    const factory = vi.fn(() => runner);
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: doc.model }, defs: [flow], desRunnerFactory: factory,
    });
    cleanups.push(() => kernel.dispose());
    expect(() => kernel.setMode('des')).not.toThrow();
    expect(kernel.mode).toBe('des');
    expect(kernel.activeExecutor).toBe(runner);
    assertRegistrations();
    expect(h.generate).toHaveBeenCalledTimes(kicks + adapters.length);
    expect(observe(runner).instances).toEqual(expected.instances);
    // Test-only path: production never starts a pre-started runner that still holds queued work.
    // With RNG v2 origin/main refuses this start with des-rng-duplicate-id; this branch accepts it,
    // keeps the queued work and kicks the generators again (queue = retained + one per adapter).
    // Clearing queued material work before the kick is the follow-up in LOP #532.
    expect(manager.getEventQueueSnapshot().slice(0, retainedQueue.length)).toEqual(retainedQueue);
    expect(manager.queuedEventCount).toBe(retainedQueue.length + adapters.length);
    expect(runner.simTime).toBe(queued ? 0 : 2);
    expect(manager.totalEventsProcessed).toBe(queued ? 0 : 1);
    await expect(runner.runFastForward({ untilSimTime: queued ? 2 : 4 })).resolves.toBe(true);
    expect(manager.totalEventsProcessed).toBe(2);
    for (let cycle = 0; cycle < 3; cycle++) {
      kernel.setMode('continuous');
      expect(kernel.mode).toBe('continuous');
      expect(runner.simTime).toBe(0);
      expect(manager.totalEventsProcessed).toBe(0);
      expect(manager.nextModelEventTime).toBe(Infinity);
      const before = h.generate.mock.calls.length;
      expect(() => kernel.setMode('des')).not.toThrow();
      expect(kernel.mode).toBe('des');
      assertRegistrations();
      expect(h.generate).toHaveBeenCalledTimes(before + adapters.length);
      expect(observe(runner)).toEqual(expected);
      await expect(runner.runFastForward({ untilSimTime: 2 })).resolves.toBe(true);
      expect({ time: runner.simTime, processed: manager.totalEventsProcessed }).toEqual(completed);
    }
    expect(factory).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
    expect(getProblems().filter(p => p.code === 'des-start-failed' || p.code === 'des-rng-duplicate-id')).toEqual([]);
  });

  it('assigns the same ids and first draws on HMI open then DES and on DES open', async () => {
    const observe = (runner: DESRunner) => runner.liveInstances.map(({ adapter }) => ({
      id: adapter.entityId, desId: adapter.desId,
      draws: Array.from({ length: 8 }, () => adapter.rngFor('document-open')!.next()),
    }));
    const hmi = harness(), hmiDoc = hmi.open('hmi');
    await hmi.completeScan(); hmiDoc.finish(); hmiDoc.enterDes();
    const expected = observe(hmiDoc.runner);
    const des = harness(), desDoc = des.open();
    await des.completeScan(); des.queueOnReplay(); des.expectStart(desDoc.finish);
    expect(observe(desDoc.runner)).toEqual(expected);
  });

  it('still rejects two distinct adapters with the same stable RNG id', () => {
    const h = harness(), doc = h.open();
    const original = doc.runner.liveInstances[0];
    const other = doc.runner.addInstance(flow, original.self, original.adapter.node, undefined, { desId: ID });
    expect(other).not.toBe(original.adapter);
    doc.runner.clearMUs(); // a real restart, rather than a second kick of a live run
    expect(doc.start).toThrow(`des-rng-duplicate-id: ${ID}`);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulationController } from '../../src/core/viewer/rv-viewer-simulation';
import { Object3D, Scene } from 'three';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import type { SimulationTopology } from '../../src/core/material-flow/simulation-executor';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { SimulationRuntime } from '../../src/core/engine/rv-simulation-runtime';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { SimRunPreparation } from '../../src/core/sim-run-preparation';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { createSignalWriter } from '../../src/core/engine/rv-signal-store';
import { clearAllProblems, getProblem, getProblems } from '../../src/core/hmi/problems-store';
import { DesRunPreparation, preparationRegistry } from '../../src/plugins/des/rv-des-run-preparation';
import { RunReleasedSignal, guardedOriginal, setRunGuardEnabledForTests } from '../../src/plugins/des/rv-des-run-guard';
import type { CycleParticipant, EventParticipant } from '../../src/core/sim-event-facade';
import type { SnapshotProvider } from '../../src/core/sdk/rv-snapshot-contract-types';
import { runnerFixture } from './runner-fixture';
import { cycleRunnerFixture } from './cycle-runner-fixture';
import { ACTION_INDEX, registerAction } from '../../src/plugins/des/rv-des-named-actions';
import type { Snapshottable } from '../../src/core/sdk/rv-snapshot-contract-types';
import type { SettleController } from '../../src/plugins/des/rv-des-settle';
import { DESManager } from '../../src/plugins/des/rv-des-manager';
import type { DESEventQueue } from '../../src/plugins/des/rv-des-event-queue';

const kernels: SimulationKernel[] = [];
let expectedModeFailure = false;
beforeEach(() => { expectedModeFailure = false; vi.spyOn(console, 'error'); });
afterEach(() => {
  try {
    kernels.splice(0).forEach(k => k.dispose());
    if (!expectedModeFailure) {
      expect(console.error).not.toHaveBeenCalledWith(expect.stringMatching(/setMode\(.*failed/), expect.anything());
    }
  } finally { vi.restoreAllMocks(); clearAllProblems(); }
});

function expectModeFailure() {
  expectedModeFailure = true;
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

function world(sharedFeatures?: FeatureLoader) {
  const scene = new Scene(); scene.name = 'Root';
  for (const [name, props] of [
    ['Source', { Interval: 1, LimitNumber: true, MaxNumberMUs: 1 }],
    ['Station', { ProcessingTime: 0.25 }], ['Sink', {}],
  ] as const) {
    const node = new Object3D(); node.name = name;
    node.userData.realvirtual = { [name]: props }; scene.add(node);
  }
  const f = runnerFixture(scene);
  const [source, station, sink] = ['Source', 'Station', 'Sink'].map(n => f.components.find(c => c.node.name === n)!);
  source.nextComponents = [station]; station.previousComponents = [source];
  station.nextComponents = [sink]; sink.previousComponents = [station];
  const log: string[] = [];
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    scene, signalStore: f.signalStore, documentOpenId: 1, features: null as unknown as FeatureLoader,
  });
  let currentKernel: SimulationKernel;
  Object.defineProperty(viewer, 'simulationKernel', { get: () => currentKernel });
  const features = viewer.features = sharedFeatures ?? new FeatureLoader(viewer as never);
  const ctx = new PluginContextImpl(viewer as never).forPlugin('probe');
  const continuous = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} });
  const topology: SimulationTopology = { root: scene, host: f.host, runHooks: features.runHooks };
  const kernel = currentKernel = new SimulationKernel({ continuousRunner: continuous, topology, desRunnerFactory: () => f.runner });
  kernels.push(kernel);
  const ensureDiscrete = vi.fn(async () => {
    await features.preloadAll();
  });
  const runtime = new SimulationRuntime({
    getKernel: () => currentKernel, getLoop: () => { throw new Error('unused loop'); }, emit() {},
    runCodeReady: () => { features.runHooks.registry?.assertIdle(); return features.runCodeReady; },
    ensureDiscrete,
  });
  const store = f.signalStore;
  store.register('produced', 'Root/Produced', 0, 'PLCInputInt');
  store.register('enabled', 'Root/Enabled', true, 'PLCOutputBool');
  store.register('feedback', 'Root/Feedback', true, 'PLCInputBool');
  const sourceWriter = createSignalWriter(store, 'source-probe', 'component');
  const sourceDef = f.runner.liveInstances.find(i => i.def.type === 'Source')!.def;
  // Definitions are global. Capture the implementation, never the shared spy,
  // and instrument only this fixture's Source when another fixture wraps it.
  const setup = vi.isMockFunction(sourceDef.setup) ? sourceDef.setup.getMockImplementation()! : sourceDef.setup!;
  vi.spyOn(sourceDef, 'setup').mockImplementation(self => {
    if (self.node === source.node) { log.push('material'); sourceWriter.set('produced', 0); }
    setup(self);
  });
  const onGenerate = sourceDef.des!.onGenerate!;
  const generate = vi.isMockFunction(onGenerate) ? onGenerate.getMockImplementation()! : onGenerate;
  vi.spyOn(sourceDef.des!, 'onGenerate').mockImplementation(self => {
    generate(self);
    // A test source exposes its actual production counter over the real signal bus.
    // The plugin observes it through its real event participant, without a spawn API.
    if (self.node === source.node) sourceWriter.set('produced', Number(self.local.generated));
  });
  const create = f.runner.createMU.bind(f.runner);
  const created = vi.spyOn(f.runner, 'createMU').mockImplementation(id => { log.push('spawn'); return create(id); });
  return { ...f, scene, viewer, kernel, ctx, features, runtime, ensureDiscrete, log, created, continuous, topology,
    getKernel: () => currentKernel,
    replaceKernel(next: SimulationKernel) { currentKernel = next; viewer.documentOpenId++; },
    mark() { log.length = 0; created.mockClear(); },
  };
}

type World = ReturnType<typeof world>;
function install(w: World, id = 'probe', preload?: () => Promise<void>, extra?: (run: SimRunPreparation) => void) {
  let resources = 0, first = 0, inputEnabled = false, replays = 0;
  const inputs = new SignalReapplyRegistry();
  let last!: SimRunPreparation;
  const writer = createSignalWriter(w.signalStore, id, 'plugin');
  const release = w.ctx.registerRunPreparation(id, {
    preload,
    prepare(run) {
      last = run; w.log.push('prepare'); resources++;
      run.own(() => { resources--; });
      run.events.registerEventParticipant(`${id}.observer`, 20, {
        readSet: () => ['produced'], dueTime: () => null,
        settle(_time, image) { if (!first && image.get('produced') === 1) first = 1; return false; },
      });
      run.events.wake(`${id}.observer`);
      run.own(inputs.register('Root/Enabled', context => {
        expect(context).toEqual({ replay: true }); replays++;
        inputEnabled = w.signalStore.get('enabled') === true;
      }));
      run.resetState(() => { w.log.push('reset'); first = 0; inputEnabled = false; replays = 0; });
      run.neutralizeFeedback(() => { w.log.push('neutral'); writer.set('feedback', false); });
      run.replayInputs(() => { w.log.push('replay'); inputs.reapplyAll(); });
      extra?.(run);
    },
  });
  return { release, get inputEnabled() { return inputEnabled; }, get replays() { return replays; }, get resources() { return resources; }, get first() { return first; }, get last() { return last; } };
}

function firstMU(w: World, plugin: ReturnType<typeof install>) {
  expect(w.kernel.mode).toBe('des');
  expect(w.log).toEqual(['prepare', 'reset', 'neutral', 'replay', 'material', 'spawn']);
  expect(w.created).toHaveBeenCalledTimes(1);
  expect(w.signalStore.get('enabled')).toBe(true);
  expect(w.signalStore.get('feedback')).toBe(false);
  expect(plugin.inputEnabled).toBe(true); expect(plugin.replays).toBe(1);
  w.kernel.tick(0.01);
  expect(plugin.first).toBe(1);
}

describe('synchronous DES run preparation', () => {
  it('awaits the component-feature preparation boundary before a rebind', async () => {
    const w = world(); w.kernel.setMode('des'); w.mark();
    const loading = deferred(), entered = deferred();
    let plugin!: ReturnType<typeof install>;
    w.features.define({ id: 'probe-feature', label: 'Probe', origin: 'core', activation: ['component:RunProbe'],
      load: async () => ({ activate() { plugin = install(w, 'cold', () => { entered.resolve(); return loading.promise; }); } }),
    });
    const load = w.features.ensureForComponentTypes(['RunProbe']).then(() => w.kernel.rebindScene());
    await entered.promise;
    expect(w.created).not.toHaveBeenCalled(); expect(plugin.resources).toBe(0);
    loading.resolve(); await load;
    firstMU(w, plugin);
  });

  it.each(['start', 'reset', 'rebind', 'roundtrip'] as const)('%s stays synchronous and sees the first MU', scenario => {
    const w = world(), plugin = install(w);
    if (scenario !== 'start') w.kernel.setMode('des');
    if (scenario === 'roundtrip') w.kernel.setMode('continuous');
    w.mark();
    const result = scenario === 'reset' ? w.kernel.reset()
      : scenario === 'rebind' ? w.kernel.rebindScene() : w.kernel.setMode('des');
    expect(result).toBeUndefined(); firstMU(w, plugin);
    expect(plugin.resources).toBe(1); expect(w.ctx.simEvents?.incompleteRunOwners).toEqual([]);
  });

  it('keeps the endpoint scope across continueRun', () => {
    const w = world(), plugin = install(w); w.kernel.setMode('des'); w.runner.setEndTime(0.5);
    for (let i = 0; i < 64 && !w.runner.runComplete; i++) w.runner.tick(0.1);
    expect(w.runner.runComplete?.reason).toBe('duration-reached');
    w.mark(); expect(w.runner.continueRun()).toBe(true);
    expect(w.log).toEqual([]); expect(plugin.resources).toBe(1);
  });

  it.each(['unready', 'late', 'late-ready'] as const)('%s registration stays incomplete until reset and never gates', async scenario => {
    const w = world(), loading = deferred();
    if (scenario !== 'unready') w.kernel.setMode('des');
    const plugin = install(w, 'missing', scenario === 'late-ready' ? undefined : () => loading.promise);
    if (scenario === 'unready') w.kernel.setMode('des');
    expect(plugin.resources).toBe(0);
    expect(w.runner.incompleteRunOwners).toEqual(['missing']);
    await w.runner.whenCycleOwnersReady();
    const preload = w.features.preloadAll(); loading.resolve(); await preload;
    expect(w.runner.incompleteRunOwners).toEqual(['missing']); expect(plugin.resources).toBe(0);
    w.mark(); expect(w.kernel.reset()).toBeUndefined(); firstMU(w, plugin);
    expect(w.runner.incompleteRunOwners).toEqual([]);
  });

  it.each(['prepare', 'reset', 'neutral', 'replay', 'generator'] as const)('releases on %s failure before rollback and can retry', failure => {
    const w = world(), releases: number[] = [];
    expectModeFailure();
    let fail = true;
    const plugin = install(w, 'failing', undefined, run => {
      run.own(() => { releases.push(1); });
      run.own(() => { releases.push(2); throw new Error('release failure'); });
      if (!fail || failure === 'generator') return;
      const boom = () => { throw new Error('preparation failure'); };
      if (failure === 'prepare') boom();
      else if (failure === 'reset') run.resetState(boom);
      else if (failure === 'neutral') run.neutralizeFeedback(boom);
      else run.replayInputs(boom);
    });
    const restart = w.continuous.start.bind(w.continuous);
    const rollback = vi.spyOn(w.continuous, 'start').mockImplementation((...args) => {
      expect(plugin.resources).toBe(0); expect(releases).toEqual([2, 1]); restart(...args);
    });
    if (failure === 'generator') w.created.mockImplementationOnce(() => { throw new Error('generator failure'); });
    expect(w.kernel.setMode('des')).toBeUndefined();
    expect(w.kernel.mode).toBe('continuous'); expect(plugin.resources).toBe(0);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({
      message: failure === 'generator' ? 'generator failure' : 'preparation failure',
    }));
    expect(releases).toEqual([2, 1]); expect(rollback).toHaveBeenCalledTimes(1);
    expect(() => plugin.last.events.registerResetHook('stale', () => {})).toThrow('closed');
    // The real registry is empty, not merely the plugin's counter.
    w.runner.simEvents.registerEventParticipant('failing.observer', 20, { readSet: () => [], dueTime: () => null, settle: () => false })();
    expectedModeFailure = false; vi.mocked(console.error).mockClear();
    fail = false; w.mark(); w.kernel.setMode('des'); firstMU(w, plugin);
  });

  it.each(['reset', 'rebind'].flatMap(path => ['prepare', 'generator'].map(failure => [path, failure] as const)))
    ('%s forwards a %s failure synchronously and can restart', (path, failure) => {
      const w = world(); let fail = false;
      const plugin = install(w, 'failed-reset', undefined, () => { if (fail && failure === 'prepare') throw new Error('reset preparation failed'); });
      w.kernel.setMode('des'); fail = true;
      if (failure === 'generator') w.created.mockImplementationOnce(() => { throw new Error('reset generator failed'); });
      expect(() => path === 'reset' ? w.kernel.reset() : w.kernel.rebindScene()).toThrow('failed');
      expect(plugin.resources).toBe(0); expect(w.kernel.mode).toBe('des');
      fail = false; w.mark(); w.kernel.reset(); firstMU(w, plugin);
    });

  it.each(['prepare', 'reset', 'neutral', 'replay'].flatMap(phase => ['reset', 'rebind', 'mode', 'viewer-reset'].map(path => [phase, path] as const)))
    ('rejects reentrant %s / %s before teardown', (phase, path) => {
      const w = world(), clear = vi.spyOn(w.runner, 'clearMUs'), ending = vi.fn(), structural = vi.fn(() => false);
      w.runner.onLifecycle(ending);
      const controller = new SimulationController({ features: w.features, _structuralEditHolds: structural } as never);
      const plugin = install(w, 'reentrant', undefined, run => {
        const check = () => {
          const before = clear.mock.calls.length, lifecycle = ending.mock.calls.length;
          const operation = path === 'reset' ? () => w.kernel.reset()
            : path === 'rebind' ? () => w.kernel.rebindScene()
            : path === 'mode' ? () => w.kernel.setMode('continuous') : () => controller.resetSimulation();
          expect(operation).toThrow('during run preparation');
          expect(clear).toHaveBeenCalledTimes(before); expect(ending).toHaveBeenCalledTimes(lifecycle);
          expect(structural).not.toHaveBeenCalled();
        };
        if (phase === 'prepare') check();
        else if (phase === 'reset') run.resetState(check);
        else if (phase === 'neutral') run.neutralizeFeedback(check);
        else run.replayInputs(check);
      });
      w.kernel.setMode('des'); firstMU(w, plugin);
    });

  it('rejects an asynchronous runtime switch requested from prepare', async () => {
    const w = world(); let nested!: Promise<boolean>;
    const waiting = deferred(); install(w, 'unready', () => waiting.promise);
    install(w, 'reentrant', undefined, () => { nested = w.runtime.setModeAsync('discrete'); });
    w.kernel.setMode('des');
    await expect(nested).rejects.toThrow('during run preparation');
    expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledTimes(1);
  });

  it('rejects thenables and releases partial registrations', () => {
    const w = world(); expectModeFailure();
    const off = vi.fn();
    w.ctx.registerRunPreparation('async', { prepare(run) { run.own(off); return Promise.resolve(); } });
    w.kernel.setMode('des'); expect(w.kernel.mode).toBe('continuous'); expect(off).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({ message: expect.stringContaining('thenable') }));
  });

  it('releases a late generator failure after a cold script barrier without rollback', async () => {
    const w = world(), plugin = install(w), wiring = deferred(), failed = deferred();
    w.runner.setScriptBindingTarget({ bindDes() {}, unbindDes() {}, wiringPending: true, whenWired: () => wiring.promise });
    w.created.mockImplementationOnce(() => { throw new Error('late generator failure'); });
    const pause = w.manager.pause.bind(w.manager);
    vi.spyOn(w.manager, 'pause').mockImplementation(() => { pause(); failed.resolve(); });
    w.kernel.setMode('des'); expect(w.kernel.mode).toBe('des'); expect(w.created).not.toHaveBeenCalled();
    wiring.resolve(); await failed.promise;
    expect(w.kernel.mode).toBe('des'); expect(plugin.resources).toBe(0);
    expect(w.runner.incompleteRunOwners).toEqual(['probe']); await w.runner.whenCycleOwnersReady();
  });

  it.each(['stop', 'dispose', 'mode'] as const)('releases the live scope on %s', ending => {
    const w = world(), plugin = install(w); w.kernel.setMode('des');
    firstMU(w, plugin);
    const scope = plugin.last;
    if (ending === 'stop') w.runner.clearMUs();
    else if (ending === 'dispose') w.kernel.dispose();
    else w.kernel.setMode('continuous');
    expect(plugin.resources).toBe(0);
    expect(() => scope.events.now).toThrow('closed');
  });

  it('sorts owners and runs whole phases, then releases in reverse registration order', () => {
    const w = world(), log: string[] = [];
    for (const id of ['z', 'a']) w.ctx.registerRunPreparation(id, { prepare(run) {
      log.push(`prepare:${id}`); run.own(() => { log.push(`release:${id}`); });
      run.resetState(() => { log.push(`reset:${id}`); });
      run.neutralizeFeedback(() => { log.push(`neutral:${id}`); });
      run.replayInputs(() => { log.push(`replay:${id}`); });
    } });
    w.kernel.setMode('des'); w.kernel.setMode('continuous');
    expect(w.created).toHaveBeenCalledOnce();
    expect(w.kernel.mode).toBe('continuous');
    expect(log).toEqual(['prepare:a', 'prepare:z', 'reset:a', 'reset:z', 'neutral:a', 'neutral:z', 'replay:a', 'replay:z', 'release:z', 'release:a']);
  });

  it.each(['disabled', 'user-disabled', 'removed'] as const)('unregisters automatically when the plugin is %s', kind => {
    const w = world(), plugin = install(w); w.kernel.setMode('des');
    firstMU(w, plugin);
    expect(() => install(w)).toThrow('Duplicate run preparation');
    w.viewer.emit('plugins-changed', { id: 'probe', kind });
    expect(w.features.runHooks.pending.size).toBe(0); expect(plugin.resources).toBe(0);
    expect(w.runner.incompleteRunOwners).toEqual(['probe']);
    plugin.release(); expect(w.runner.incompleteRunOwners).toEqual(['probe']);
  });

  it('reports preload failures independently, shares pending imports and retries failures', async () => {
    const w = world(), entered = deferred(), loading = deferred(); let attempts = 0;
    const bad = install(w, 'bad', async () => { if (++attempts === 1) throw new Error('missing chunk'); });
    const good = install(w, 'good', () => { entered.resolve(); return loading.promise; });
    const first = w.features.preloadAll(), second = w.features.preloadAll();
    await entered.promise; loading.resolve(); await Promise.all([first, second]);
    expect(attempts).toBe(1); expect(getProblem('run-preload:bad')).toBeDefined();
    w.kernel.setMode('des'); expect(bad.resources).toBe(0); expect(good.resources).toBe(1);
    expect(w.runner.incompleteRunOwners).toEqual(['bad']);
    await w.features.preloadAll(); expect(attempts).toBe(2); expect(getProblem('run-preload:bad')).toBeUndefined();
    expect(bad.resources).toBe(0); w.kernel.reset(); expect(bad.resources).toBe(1);
  });

  it('commits an awaited preload on the current model kernel', async () => {
    const w = world(), entered = deferred(), loading = deferred();
    install(w, 'stale', () => { entered.resolve(); return loading.promise; });
    const pending = w.runtime.setModeAsync('discrete'); await entered.promise;
    const replacement = new SimulationKernel({ continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }), topology: w.topology, desRunnerFactory: () => w.runner });
    kernels.push(replacement); w.replaceKernel(replacement);
    loading.resolve(); expect(await pending).toBe(true);
    expect(replacement.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
  });

  it('never enters the preparation orchestrator without an owner', () => {
    const prepared = vi.spyOn(DesRunPreparation.prototype, 'start');
    const w = world();
    w.kernel.setMode('des'); w.kernel.reset(); w.kernel.rebindScene();
    w.kernel.setMode('continuous'); w.kernel.setMode('des');
    expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledTimes(4);
    expect(prepared).not.toHaveBeenCalled();
  });

  it('keeps reset and cycle progress synchronous after a failed registry import, then retries for the next run', async () => {
    const w = world();
    const chunk = Reflect.get(w.features, '_runRegistry') as { def: { load(): Promise<unknown> } };
    vi.spyOn(chunk.def, 'load').mockRejectedValueOnce(new Error('registry transport failed'));
    const plugin = install(w, 'cold', async () => {});
    await w.features.preloadAll();
    expect(getProblem('run-preload:registry')).toBeDefined();
    expect(w.kernel.setMode('des')).toBeUndefined();
    expect(w.runner.incompleteRunOwners).toEqual(['cold']); expect(plugin.resources).toBe(0);
    await w.runner.whenCycleOwnersReady();
    await w.features.preloadAll();
    expect(getProblem('run-preload:registry')).toBeUndefined(); expect(w.features.runCodeReady).toBe(true);
    expect(w.runner.incompleteRunOwners).toEqual(['cold']);
    w.mark(); expect(w.kernel.reset()).toBeUndefined(); firstMU(w, plugin);
  });

  it('skips an owner unregistered by an earlier preparation, including a replacement with the same ID', () => {
    const w = world(), stale = vi.fn(), replacement = vi.fn();
    let off = () => {};
    w.ctx.registerRunPreparation('a', { prepare() {
      off();
      w.ctx.registerRunPreparation('b', { prepare: replacement });
    } });
    off = w.ctx.registerRunPreparation('b', { prepare: stale });
    w.kernel.setMode('des');
    expect(stale).not.toHaveBeenCalled(); expect(replacement).not.toHaveBeenCalled();
    expect(w.kernel.mode).toBe('des'); expect(w.runner.incompleteRunOwners).toEqual(['b']);
  });

  it.each(['prepare', 'reset', 'neutral', 'replay'] as const)('skips all remaining callbacks after unregistration during %s', phase => {
    const w = world(), log: string[] = [], freed = vi.fn();
    let off = () => {};
    w.ctx.registerRunPreparation('a', { prepare(run) {
      const remove = () => { off(); };
      if (phase === 'prepare') remove();
      else if (phase === 'reset') run.resetState(remove);
      else if (phase === 'neutral') run.neutralizeFeedback(remove);
      else run.replayInputs(remove);
    } });
    off = w.ctx.registerRunPreparation('b', { prepare(run) {
      log.push('prepare'); run.own(freed);
      run.resetState(() => { log.push('reset'); });
      run.neutralizeFeedback(() => { log.push('neutral'); });
      run.replayInputs(() => { log.push('replay'); });
    } });
    w.kernel.setMode('des');
    const all = ['prepare', 'reset', 'neutral', 'replay'];
    expect(log).toEqual(all.slice(0, all.indexOf(phase)));
    expect(freed).toHaveBeenCalledTimes(phase === 'prepare' ? 0 : 1);
    expect(w.kernel.mode).toBe('des');
  });

  it('releases both runners independently when their shared owner unregisters', () => {
    const first = world(), second = world(first.features);
    const releases = [vi.fn(), vi.fn()]; let preparations = 0;
    const off = first.ctx.registerRunPreparation('shared', { prepare(run) { run.own(releases[preparations++]); } });
    first.kernel.setMode('des'); second.kernel.setMode('des');
    for (const w of [first, second]) {
      expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
      expect(w.signalStore.get('produced')).toBe(1);
    }
    expect(preparations).toBe(2);
    off(); off();
    for (const release of releases) expect(release).toHaveBeenCalledOnce();
    expect(first.runner.incompleteRunOwners).toEqual(['shared']);
    expect(second.runner.incompleteRunOwners).toEqual(['shared']);
  });

  it.each([false, true])('disposing an older runner preserves the newer late-owner subscription (prepared=%s)', prepared => {
    const first = world(), second = world(first.features);
    const early = vi.fn();
    if (prepared) first.ctx.registerRunPreparation('early', { prepare: early });
    first.kernel.setMode('des'); second.kernel.setMode('des');
    for (const w of [first, second]) {
      expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
      expect(w.signalStore.get('produced')).toBe(1);
      expect(w.runner.incompleteRunOwners).toEqual([]);
    }
    expect(early).toHaveBeenCalledTimes(prepared ? 2 : 0);
    first.kernel.dispose();
    second.ctx.registerRunPreparation('late', { prepare() {} });
    expect(second.runner.incompleteRunOwners).toEqual(['late']);
  });

  it.each(['hold', 'gate'] as const)('releases a pending %s even when prepare throws and a waiter is already inside it', async barrier => {
    const w = world(), never = deferred(); let ready!: Promise<void>;
    expectModeFailure();
    w.ctx.registerRunPreparation('partial', { prepare(run) {
      if (barrier === 'hold') run.events.holdProgress!(never.promise);
      else run.events.registerSnapshotGate!('partial-gate', { check: () => ({ code: 'pending', detail: 'pending' }), whenClear: () => never.promise });
      ready = w.runner.whenCycleOwnersReady();
      throw new Error('partial preparation');
    } });
    w.kernel.setMode('des');
    expect(w.kernel.mode).toBe('continuous');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({ message: 'partial preparation' }));
    await ready;
    await w.runner.whenCycleOwnersReady();
    expect(w.kernel.mode).toBe('continuous');
    // The original promise deliberately stays pending: only scope teardown can unblock this.
  });

  it('removes every facade registration after partial preparation', () => {
    const w = world(); expectModeFailure();
    const event = { readSet: () => [], dueTime: () => null, settle: () => false };
    const cycle = { step() {}, alive: () => false };
    const gate = { check: () => null, whenClear: async () => {} };
    w.ctx.registerRunPreparation('all', { prepare(run) {
      run.events.registerEventParticipant('owned', 1, event);
      run.events.reorderEventParticipant!('owned', 2);
      run.events.refreshEventParticipant!('owned', event);
      run.events.wake('owned');
      run.events.registerCycleParticipant('owned', 1, cycle);
      run.events.registerSnapshotProvider('owned', () => []);
      run.events.registerResetHook('owned', () => {});
      run.events.registerSnapshotGate!('owned', gate);
      throw new Error('after registration');
    } });
    w.kernel.setMode('des');
    expect(w.kernel.mode).toBe('continuous');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({ message: 'after registration' }));
    const events = w.runner.simEvents;
    events.registerEventParticipant('owned', 1, event)();
    events.registerCycleParticipant('owned', 1, cycle)();
    events.registerSnapshotProvider('owned', () => [])();
    events.registerResetHook('owned', () => {})();
    events.registerSnapshotGate!('owned', gate)();
  });

  it('releases an asynchronous reset hook already holding the cycle-owner barrier', async () => {
    const w = world(), entered = deferred(), never = deferred();
    const unregister = w.ctx.registerRunPreparation('reset-barrier', { prepare(run) {
      run.events.registerResetHook('reset-barrier', () => { entered.resolve(); return never.promise; });
    } });
    w.kernel.setMode('des'); w.kernel.reset();
    await entered.promise;
    const ready = w.runner.whenCycleOwnersReady();
    unregister();
    await ready;
    await w.runner.whenCycleOwnersReady();
  });

  it('defers releasing a provider when its synchronous drive-claim evaluation unregisters the owner', () => {
    const w = cycleRunnerFixture(), features = new FeatureLoader(null);
    let run!: SimRunPreparation;
    const off = features.addRunHook('provider-owner', { prepare(scope) { run = scope; } });
    w.runner.simEvents.registerCycleParticipant('keep-cycle', 0, { step() {}, alive: () => true });
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: w.scene, host: w.host, runHooks: features.runHooks }, desRunnerFactory: () => w.runner,
    });
    kernels.push(kernel); kernel.setMode('des');
    expect(kernel.mode).toBe('des'); expect(w.runner.cycleMode).toBe(true); expect(run).toBeDefined();
    const provider = vi.fn(() => { off(); return []; });
    expect(() => run.events.registerSnapshotProvider('closing-provider', provider)).not.toThrow();
    expect(provider).toHaveBeenCalledOnce();
    expect(w.runner.incompleteRunOwners).toEqual(['provider-owner']);
    // Reusing the real runner's ID proves that the returned registration was removed.
    const replacement = w.runner.simEvents.registerSnapshotProvider('closing-provider', () => []);
    replacement();
    const lateRelease = vi.fn(() => { throw new Error('release failure'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => run.own(lateRelease)).toThrow('scope provider-owner is closed');
    expect(lateRelease).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('release provider-owner failed'), expect.any(Error));
  });

  it('rolls back a provider if cycle synchronization throws before returning its release', () => {
    const w = cycleRunnerFixture(), features = new FeatureLoader(null);
    let run!: SimRunPreparation, failing = false;
    features.addRunHook('provider-sync', { prepare(scope) { run = scope; } });
    w.runner.simEvents.registerCycleParticipant('provider-cycle', 0, { step() {}, alive: () => {
      if (failing) throw new Error('provider sync failure');
      return true;
    } });
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: w.scene, host: w.host, runHooks: features.runHooks }, desRunnerFactory: () => w.runner,
    });
    kernels.push(kernel); kernel.setMode('des');
    expect(kernel.mode).toBe('des'); expect(w.runner.cycleMode).toBe(true);
    failing = true;
    expect(() => run.events.registerSnapshotProvider('provider-sync', () => [])).toThrow('provider sync failure');
    failing = false;
    const provider = () => [];
    const oldRelease = w.runner.simEvents.registerSnapshotProvider('provider-sync', provider);
    oldRelease();
    const replacement = w.runner.simEvents.registerSnapshotProvider('provider-sync', provider);
    oldRelease();
    expect(() => w.runner.simEvents.registerSnapshotProvider('provider-sync', provider)).toThrow('duplicate snapshot provider');
    replacement();
  });

  it.each(['readSet', 'dueTime'].flatMap(callback => ['unregister', 'throw'].map(failure => [callback, failure] as const)))
    ('cleans a delayed event bind when %s calls %s, then restarts with the same ID', (callback, failure) => {
    const w = world(), oldSettle = vi.fn(() => false);
    let unregister!: () => void;
    const act = () => {
      if (failure === 'throw') throw new Error('bind due failure');
      unregister();
    };
    const dueTime = vi.fn(() => { if (callback === 'dueTime') act(); return 10; });
    const readSet = vi.fn(() => { if (callback === 'readSet') act(); return []; });
    unregister = w.ctx.registerRunPreparation('binding', { prepare(run) {
      run.events.registerEventParticipant('binding.event', 1, { readSet, dueTime, settle: oldSettle });
      expect(dueTime).not.toHaveBeenCalled(); // Registration is deferred until the real start-body bind.
    } });
    if (failure === 'throw') expectModeFailure();
    w.kernel.setMode('des');
    expect(readSet).toHaveBeenCalledOnce();
    expect(dueTime).toHaveBeenCalledTimes(callback === 'readSet' && failure === 'throw' ? 0 : 1);
    expect(w.kernel.mode).toBe(failure === 'throw' ? 'continuous' : 'des');
    if (failure === 'throw') {
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('failed'), expect.objectContaining({ message: 'bind due failure' }));
    }
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(settle.run.image.has('binding.event')).toBe(false);
    expect(settle.run.batches.has('binding.event')).toBe(false);
    expect(settle.run.dues.has('binding.event')).toBe(false);
    expect(settle.run.dirty).not.toContain('binding.event');
    unregister(); w.kernel.setMode('continuous'); w.mark();
    const nextSettle = vi.fn(() => false);
    w.ctx.registerRunPreparation('binding', { prepare(run) {
      run.events.registerEventParticipant('binding.event', 1, { readSet: () => [], dueTime: () => 10, settle: nextSettle });
    } });
    w.kernel.setMode('des');
    expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
    expect(settle.run.dues.has('binding.event')).toBe(true);
    w.kernel.tick(0.01);
    expect(nextSettle).toHaveBeenCalledOnce(); expect(oldSettle).not.toHaveBeenCalled();
    expect(dueTime).toHaveBeenCalledTimes(callback === 'readSet' && failure === 'throw' ? 0 : 1);
  });

  it.each(['live', 'bind'].flatMap(path => ['readSet', 'dueTime'].map(callback => [path, callback] as const)))
    ('reserves the participant through %s %s despite owner replacement (N6)', (path, callback) => {
      const w = world(), freed = vi.fn(), replacement = vi.fn(), oldSettle = vi.fn(() => false);
      let a!: SimRunPreparation, b!: SimRunPreparation, unregister = () => {};
      w.ctx.registerRunPreparation('a-recipient', { prepare(run) { b = run; } });
      const nextSettle = vi.fn(() => false);
      const other = { readSet: () => [], dueTime: () => null, settle: nextSettle };
      const act = () => {
        unregister();
        expect(freed).not.toHaveBeenCalled();
        expect(() => a.events.registerEventParticipant('new-call', 1, other)).toThrow('scope b-original is closed');
        expect(() => b.events.registerEventParticipant('reserved.event', 1, other)).toThrow('duplicate');
        w.ctx.registerRunPreparation('b-original', { prepare: replacement });
      };
      const participant = {
        readSet: () => { if (callback === 'readSet') act(); return []; },
        dueTime: () => { if (callback === 'dueTime') act(); return 10; }, settle: oldSettle,
      };
      unregister = w.ctx.registerRunPreparation('b-original', { prepare(run) {
        a = run; run.own(freed);
        if (path === 'bind') run.events.registerEventParticipant('reserved.event', 1, participant);
      } });
      w.kernel.setMode('des');
      if (path === 'live') a.events.registerEventParticipant('reserved.event', 1, participant);
      expect(freed).toHaveBeenCalledOnce(); expect(replacement).not.toHaveBeenCalled();
      expect(w.runner.incompleteRunOwners).toContain('b-original');
      const settle = Reflect.get(w.runner, 'settle') as SettleController;
      expect(settle.run.image.has('reserved.event')).toBe(false);
      expect(settle.run.batches.has('reserved.event')).toBe(false);
      expect(settle.run.dues.has('reserved.event')).toBe(false);
      expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
      b.events.registerEventParticipant('reserved.event', 1, other);
      b.events.wake('reserved.event'); w.kernel.tick(0.01);
      expect(nextSettle).toHaveBeenCalledOnce(); expect(oldSettle).not.toHaveBeenCalled();
    });

  it('keeps nested raw registrations outside the scoped rollback policy', () => {
    const w = world();
    let run!: SimRunPreparation;
    const unregister = w.ctx.registerRunPreparation('nested-raw', { prepare(scope) { run = scope; } });
    w.kernel.setMode('des');
    const raw = { readSet: () => [], settle: () => false, dueTime: () => { throw new Error('nested raw failure'); } };
    run.events.registerEventParticipant('scoped-outer', 1, {
      readSet: () => {
        expect(() => w.runner.simEvents.registerEventParticipant('nested-raw', 2, raw)).toThrow('nested raw failure');
        return [];
      }, dueTime: () => null, settle: () => false,
    });
    unregister();
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(settle.run.image.has('scoped-outer')).toBe(false);
    expect(settle.run.image.has('nested-raw')).toBe(true);
    expect(settle.run.batches.has('nested-raw')).toBe(true);
    expect(() => settle.registerEventParticipant('nested-raw', 2, raw)).toThrow('duplicate');
  });

  it('preserves an older raw registration when a scoped bind rejects the same participant object', () => {
    const w = world();
    let run!: SimRunPreparation;
    w.ctx.registerRunPreparation('duplicate-bind', { prepare(scope) { run = scope; } });
    w.kernel.setMode('des');
    const participant = { readSet: () => [], settle: () => false, dueTime: vi.fn(() => { throw new Error('raw due failure'); }) };
    expect(() => w.runner.simEvents.registerEventParticipant('raw-residue', 1, participant)).toThrow('raw due failure');
    expect(() => run.events.registerEventParticipant('raw-residue', 1, participant)).toThrow('duplicate');
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(settle.run.image.has('raw-residue')).toBe(true);
    expect(settle.run.batches.has('raw-residue')).toBe(true);
    expect(() => settle.registerEventParticipant('raw-residue', 1, participant)).toThrow('duplicate');
    expect(participant.dueTime).toHaveBeenCalledOnce();
  });

  it.each(['live', 'bind'] as const)('drains pending closure in finally when %s dueTime throws', path => {
    const w = world(), freed = vi.fn();
    let run!: SimRunPreparation, unregister = () => {};
    const participant = { readSet: () => [], settle: () => false, dueTime: () => {
      unregister(); expect(freed).not.toHaveBeenCalled(); throw new Error('unregistered bind failure');
    } };
    unregister = w.ctx.registerRunPreparation('throwing-bind', { prepare(scope) {
      run = scope; run.own(freed);
      if (path === 'bind') run.events.registerEventParticipant('throwing.event', 1, participant);
    } });
    if (path === 'bind') expectModeFailure();
    w.kernel.setMode('des');
    if (path === 'live') expect(() => run.events.registerEventParticipant('throwing.event', 1, participant)).toThrow('unregistered bind failure');
    expect(freed).toHaveBeenCalledOnce();
    const preparation = Reflect.get(w.runner, '_runPreparation').run;
    expect(Reflect.get(preparation, 'operationDepth')).toBe(0);
    expect(Reflect.get(preparation, 'pendingClose').size).toBe(0);
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(settle.run.image.has('throwing.event')).toBe(false);
    expect(settle.run.batches.has('throwing.event')).toBe(false);
    expect(settle.run.dues.has('throwing.event')).toBe(false);
    w.runner.simEvents.registerEventParticipant('throwing.event', 1, { readSet: () => [], dueTime: () => null, settle: () => false })();
  });

  it.each(['live', 'bind'] as const)('defers provider teardown through its %s drive-claim operation and permits restart', path => {
    const w = cycleRunnerFixture(), features = new FeatureLoader(null), freed = vi.fn();
    const during: number[] = [];
    let run!: SimRunPreparation, unregister = () => {};
    const provider = vi.fn(() => {
      unregister(); during.push(freed.mock.calls.length); return [];
    });
    w.runner.simEvents.registerCycleParticipant('keep-cycle', 0, { step() {}, alive: () => true });
    unregister = features.addRunHook('provider', { prepare(scope) {
      run = scope; run.own(freed);
      if (path === 'bind') run.events.registerSnapshotProvider('owned-provider', provider);
    } });
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: w.scene, host: w.host, runHooks: features.runHooks }, desRunnerFactory: () => w.runner,
    });
    kernels.push(kernel); kernel.setMode('des');
    if (path === 'live') run.events.registerSnapshotProvider('owned-provider', provider);
    expect(freed).toHaveBeenCalledOnce(); expect(provider).toHaveBeenCalled();
    expect(during).toEqual(during.map(() => 0));
    expect(kernel.mode).toBe('des');
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
    const after = vi.fn(() => []);
    features.addRunHook('provider', { prepare(scope) { scope.events.registerSnapshotProvider('owned-provider', after); } });
    provider.mockClear(); kernel.reset();
    expect(after).toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  });

  it.each(['readSet', 'dueTime'].flatMap(callback => ['unregister', 'throw'].map(failure => [callback, failure] as const)))
    ('rolls back a live event registration from %s with %s', (callback, failure) => {
      const w = world();
      let run!: SimRunPreparation;
      const unregister = w.ctx.registerRunPreparation('live-event', { prepare(scope) { run = scope; } });
      w.kernel.setMode('des'); expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
      const act = () => { if (failure === 'throw') throw new Error('live event failure'); unregister(); };
      const register = () => run.events.registerEventParticipant('live.event', 1, {
        readSet: () => { if (callback === 'readSet') act(); return []; },
        dueTime: () => { if (callback === 'dueTime') act(); return 10; }, settle: () => false,
      });
      if (failure === 'throw') expect(register).toThrow('live event failure');
      else expect(register).not.toThrow();
      const settle = Reflect.get(w.runner, 'settle') as SettleController;
      expect(settle.run.image.has('live.event')).toBe(false);
      expect(settle.run.batches.has('live.event')).toBe(false);
      expect(settle.run.dues.has('live.event')).toBe(false);
      w.runner.simEvents.registerEventParticipant('live.event', 1, { readSet: () => [], dueTime: () => null, settle: () => false })();
    });

  it.each(['readSet', 'dueTime', 'reset'] as const)('does not recreate a removed event during %s', callback => {
    const w = world();
    let run!: SimRunPreparation;
    let resetting = false;
    const unregister = w.ctx.registerRunPreparation('refresh', { prepare(scope) {
      run = scope;
      scope.events.registerEventParticipant('refresh.event', 1, {
        readSet: () => [], dueTime: () => { if (resetting) unregister(); return 10; }, settle: () => false,
      });
      scope.events.registerEventParticipant('refresh.second', 2, { readSet: () => [], dueTime: () => 10, settle: () => false });
    } });
    w.kernel.setMode('des'); expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    if (callback === 'reset') { resetting = true; Reflect.get(w.runner, '_resetCycleOwners').call(w.runner); }
    else run.events.refreshEventParticipant!('refresh.event', {
      readSet: () => { if (callback === 'readSet') unregister(); return []; },
      dueTime: () => { if (callback === 'dueTime') unregister(); return 20; }, settle: () => false,
    });
    for (const id of ['refresh.event', 'refresh.second']) {
      expect(settle.run.image.has(id)).toBe(false);
      expect(settle.run.batches.has(id)).toBe(false);
      expect(settle.run.dues.has(id)).toBe(false);
      expect(settle.run.dirty).not.toContain(id);
    }
    w.runner.simEvents.registerEventParticipant('refresh.event', 1, { readSet: () => [], dueTime: () => null, settle: () => false })();
  });

  it.each(['bind', 'live'].flatMap(path => ['unregister', 'throw'].map(failure => [path, failure] as const)))
    ('releases a cycle registration from alive during %s with %s and permits restart', (path, failure) => {
      const w = cycleRunnerFixture(), features = new FeatureLoader(null);
      let run!: SimRunPreparation, armed = false, unregister!: () => void;
      const participant = { step() {}, alive: vi.fn(() => {
        if (!armed) return false;
        if (failure === 'throw') throw new Error('cycle alive failure');
        unregister(); return true;
      }) };
      unregister = features.addRunHook('cycle-binding', { prepare(scope) {
        run = scope;
        if (path === 'bind') { armed = true; scope.events.registerCycleParticipant('cycle.binding', 1, participant); }
      } });
      const kernel = new SimulationKernel({
        continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
        topology: { root: w.scene, host: w.host, runHooks: features.runHooks }, desRunnerFactory: () => w.runner,
      });
      kernels.push(kernel);
      if (path === 'bind' && failure === 'throw') expectModeFailure();
      kernel.setMode('des');
      if (path === 'live') {
        expect(kernel.mode).toBe('des'); armed = true;
        const register = () => run.events.registerCycleParticipant('cycle.binding', 1, participant);
        if (failure === 'throw') expect(register).toThrow('cycle alive failure');
        else expect(register).not.toThrow();
      } else {
        expect(kernel.mode).toBe(failure === 'throw' ? 'continuous' : 'des');
      }
      expect(participant.alive).toHaveBeenCalled();
      armed = false; unregister(); kernel.setMode('continuous');
      const replacement = vi.fn(() => false);
      features.addRunHook('cycle-binding', { prepare(scope) {
        scope.events.registerCycleParticipant('cycle.binding', 1, { step() {}, alive: replacement });
      } });
      participant.alive.mockClear(); kernel.setMode('des');
      expect(kernel.mode).toBe('des'); expect(replacement).toHaveBeenCalled();
      expect(participant.alive).not.toHaveBeenCalled();
    });

  it('binds a late owner to the shared guard before a second runner has ever prepared', () => {
    const first = world(), second = world(first.features);
    first.kernel.setMode('des'); second.kernel.setMode('des');
    for (const w of [first, second]) {
      expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
      expect(w.signalStore.get('produced')).toBe(1);
    }
    // Sim time only advances to the time of a processed event. The single MU is created at t=0 and
    // enters the station (0.25 s), so no event is due before it ends; a tick below that moves the render
    // clock but not currentTime, and reaching 0.25 would send the only MU to the sink. The time is
    // therefore 0 here by construction; the nested checks compare it before/after.
    second.kernel.tick(0.1);
    expect(second.manager.currentTime).toBe(0);
    expect(second.manager.liveMuCount).toBe(1);
    expect(second.manager.queuedEventCount).toBeGreaterThan(0);
    expect(second.runner.simEvents.isEventDriven()).toBe(true);
    const ending = vi.fn(), prepared = vi.fn();
    const clear = vi.spyOn(second.runner, 'clearMUs'), cancel = vi.spyOn(second.runner, 'cancelFastForward');
    second.runner.onLifecycle(ending);
    let checkNested = true;
    first.ctx.registerRunPreparation('late', { prepare() {
      prepared();
      if (!checkNested) return;
      const operations = [
        () => second.runner.reset(),
        () => second.runner.start([], second.topology),
        () => second.runner.clearMUs(),
        () => second.runner.suspend(),
        () => second.runner.rebindScene(),
        () => second.runner.dispose(),
        () => second.runner.restoreFull({}),
        () => second.runner.restoreJson('{}'),
      ];
      const time = second.manager.currentTime, queue = second.manager.getEventQueueSnapshot();
      const mu = second.manager.getMU(0)!;
      const generation = Reflect.get(second.runner, '_cycleOwnersGeneration');
      expect(mu).not.toBeNull(); expect(mu.retired).toBe(false);
      for (const operation of operations) {
        const clears = clear.mock.calls.length, lifecycles = ending.mock.calls.length;
        expect(operation).toThrow('during run preparation');
        // clearMUs itself is spied too; only that direct call may increment its count.
        expect(clear).toHaveBeenCalledTimes(clears + (operation === operations[2] ? 1 : 0));
        expect(ending).toHaveBeenCalledTimes(lifecycles); expect(cancel).not.toHaveBeenCalled();
        expect(Reflect.get(second.runner, '_cycleOwnersGeneration')).toBe(generation);
        expect(second.manager.currentTime).toBe(time);
        expect(second.manager.getEventQueueSnapshot()).toEqual(queue);
        expect(second.manager.muCount).toBe(1); expect(second.manager.liveMuCount).toBe(1);
        expect(second.manager.getMU(0)).toBe(mu); expect(mu.retired).toBe(false);
        expect(second.runner.simEvents.isEventDriven()).toBe(true);
        expect(second.created).toHaveBeenCalledOnce(); expect(second.kernel.mode).toBe('des');
      }
    } });
    expect(second.runner.incompleteRunOwners).toEqual(['late']);
    first.mark(); first.kernel.reset();
    expect(first.kernel.mode).toBe('des'); expect(first.created).toHaveBeenCalledOnce();
    expect(prepared).toHaveBeenCalledOnce(); expect(second.runner.incompleteRunOwners).toEqual(['late']);
    checkNested = false; second.mark(); second.runner.reset();
    expect(second.kernel.mode).toBe('des'); expect(second.created).toHaveBeenCalledOnce();
    expect(prepared).toHaveBeenCalledTimes(2); expect(second.runner.incompleteRunOwners).toEqual([]);
  });

  it.each(['setMode', 'setModeAsync'].flatMap(method => ['continuous', 'des'].map(initial => [method, initial] as const)))
    ('%s commits despite a direct kernel request from %s while preparation loads', async (method, initial) => {
      const w = world(), entered = deferred(), loading = deferred();
      if (initial === 'des') { w.kernel.setMode('des'); expect(w.kernel.mode).toBe('des'); }
      w.mark();
      const plugin = install(w, 'waiting', () => { entered.resolve(); return loading.promise; });
      const pending = w.runtime[method as 'setMode' | 'setModeAsync']('discrete');
      await entered.promise;
      expect(w.kernel.setMode('continuous')).toBeUndefined();
      expect(w.kernel.mode).toBe('continuous');
      loading.resolve();
      if (method === 'setModeAsync') expect(await pending).toBe(true);
      else await w.ensureDiscrete.mock.results[0].value;
      expect(w.kernel.mode).toBe('des'); expect(plugin.resources).toBe(1);
      expect(w.created).toHaveBeenCalledOnce();
    });

  it.each((['setMode', 'setModeAsync'] as const).flatMap(method => [false, true].map(prepared => [method, prepared] as const)))
    ('%s commits despite a direct kernel request during feature-only loading with ready preparations=%s', async (method, prepared) => {
    const w = world(), entered = deferred(), loading = deferred();
    const plugin = prepared ? install(w, 'ready') : undefined;
    if (prepared) await w.features.preloadAll();
    w.kernel.registerDesRunnerFactory(null);
    const ensure = vi.fn(async () => { entered.resolve(); await loading.promise; w.kernel.registerDesRunnerFactory(() => w.runner); });
    const runtime = new SimulationRuntime({ getKernel: w.getKernel, ensureDiscrete: ensure,
      getLoop: () => { throw new Error('unused'); }, emit() {},
      runCodeReady: () => w.features.runCodeReady,
    });
    const pending = runtime[method]('discrete'); await entered.promise;
    w.kernel.setMode('continuous'); loading.resolve();
    if (method === 'setModeAsync') expect(await pending).toBe(true);
    else await ensure.mock.results[0].value;
    expect(w.kernel.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
    expect(w.signalStore.get('produced')).toBe(1);
    if (plugin) expect(plugin.resources).toBe(1);
  });

  it.each(['setMode', 'setModeAsync'] as const)('%s yields to a newer runtime request while preparation loads', async method => {
    const w = world(), entered = deferred(), loading = deferred();
    const plugin = install(w, 'superseded', () => { entered.resolve(); return loading.promise; });
    const pending = w.runtime[method]('discrete'); await entered.promise;
    w.runtime.setMode('continuous');
    expect(w.kernel.mode).toBe('continuous');
    loading.resolve();
    if (method === 'setModeAsync') expect(await pending).toBe(false);
    else await w.ensureDiscrete.mock.results[0].value;
    expect(w.kernel.mode).toBe('continuous'); expect(plugin.resources).toBe(0);
    expect(w.created).not.toHaveBeenCalled();
  });

  it('counts independent preparation frames instead of overwriting a shared reentry guard', () => {
    const runHooks = preparationRegistry(world().features.runHooks)!;
    const leaveFirst = runHooks.beginPreparation(), leaveSecond = runHooks.beginPreparation();
    leaveFirst(); leaveFirst();
    expect(() => runHooks.assertIdle()).toThrow('during run preparation');
    leaveSecond();
    expect(() => runHooks.assertIdle()).not.toThrow();
  });

  it.each((['setMode', 'setModeAsync'] as const).flatMap(method => [false, true].map(direct => [method, direct] as const)))
    ('%s keeps a feature-only request across a model change despite a direct request (direct=%s)', async (method, direct) => {
    const w = world(), entered = deferred(), loading = deferred();
    w.kernel.registerDesRunnerFactory(null);
    const ensure = vi.fn(async () => { entered.resolve(); await loading.promise; });
    const runtime = new SimulationRuntime({
      getKernel: w.getKernel,
      getLoop: () => { throw new Error('unused'); }, emit() {}, ensureDiscrete: ensure,
      runCodeReady: () => w.features.runCodeReady,
    });
    const pending = runtime[method]('discrete');
    await entered.promise;
    const replacement = new SimulationKernel({ continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: w.topology, desRunnerFactory: () => w.runner });
    kernels.push(replacement); w.replaceKernel(replacement);
    if (direct) replacement.setMode('continuous');
    loading.resolve();
    if (method === 'setModeAsync') expect(await pending).toBe(true);
    else await ensure.mock.results[0].value;
    expect(replacement.mode).toBe('des');
    expect(w.created).toHaveBeenCalledOnce();
    expect(w.signalStore.get('produced')).toBe(1);
  });

  it.each(['setMode', 'setModeAsync'] as const)('%s commits on the current kernel when feature activation introduces a cold preparation', async method => {
    const w = world(), entered = deferred(), loading = deferred();
    w.kernel.registerDesRunnerFactory(null);
    const ensure = vi.fn(async () => {
      install(w, 'introduced', () => { entered.resolve(); return loading.promise; });
      await w.features.preloadAll();
    });
    const runtime = new SimulationRuntime({
      getKernel: w.getKernel,
      getLoop: () => { throw new Error('unused'); }, emit() {}, ensureDiscrete: ensure,
      runCodeReady: () => w.features.runCodeReady,
    });
    const pending = runtime[method]('discrete'); await entered.promise;
    const replacement = new SimulationKernel({ continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: w.topology, desRunnerFactory: () => w.runner });
    kernels.push(replacement); w.replaceKernel(replacement);
    loading.resolve();
    if (method === 'setModeAsync') expect(await pending).toBe(true);
    else await ensure.mock.results[0].value;
    expect(replacement.mode).toBe('des'); expect(w.created).toHaveBeenCalledOnce();
  });

  it.each(['tick', 'hybrid', 'standalone-ff', 'step', 'async-ff'] as const)
    ('defers removal from dueTime after a regular settle through %s', async path => {
    const w = world(), freed = vi.fn();
    let evaluated = false, removed = false, unregister = () => {};
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    unregister = w.ctx.registerRunPreparation('post-settle', { prepare(run) {
      run.own(freed);
      run.events.registerEventParticipant('post-settle.event', 1, {
        readSet: () => [], settle: () => { evaluated = true; return false; },
        dueTime: () => {
          if (evaluated && !removed) {
            removed = true; unregister();
            expect(freed).not.toHaveBeenCalled();
            expect(() => run.events.wake('post-settle.event')).toThrow('closed');
          }
          return 100;
        },
      });
      run.events.wake('post-settle.event');
    } });
    w.kernel.setMode('des');
    expect(evaluated).toBe(false); expect(freed).not.toHaveBeenCalled();
    const preparation = Reflect.get(w.runner, '_runPreparation').run as DesRunPreparation;
    const enter = vi.spyOn(preparation, 'enter');
    if (path === 'step') {
      // Source events can precede Core.Settle at the same event time.
      for (let i = 0; i < 100 && !removed; i++) w.runner.step();
    } else if (path === 'async-ff') {
      w.runner.setEndTime(1); enter.mockClear();
      await w.runner.runFastForward();
    } else {
      if (path !== 'tick') w.runner.setSubMode(path === 'hybrid' ? 'hybrid' : 'fastforward');
      enter.mockClear(); w.runner.tick(0.01);
      // Includes Core.Due, Settle and post-dispatch, never a count per event.
      expect(enter).toHaveBeenCalledOnce();
    }
    expect(evaluated).toBe(true); expect(removed).toBe(true); expect(freed).toHaveBeenCalledOnce();
    expect(Reflect.get(preparation, 'operationDepth')).toBe(0);
    expect(Reflect.get(w.runner, 'eventOwners').has('post-settle.event')).toBe(false);
    expect(settle.run.image.has('post-settle.event')).toBe(false);
    expect(settle.run.batches.has('post-settle.event')).toBe(false);
    expect(settle.run.dues.has('post-settle.event')).toBe(false);
    expect(settle.run.dirty).not.toContain('post-settle.event');
    expect(settle.stateProblems(settle.run)).toEqual([]);
    expect(w.manager.exportQueue(() => '', data => data as never)
      .some(event => event.action === 'Core.Due' && (event.data as { participant?: string })?.participant === 'post-settle.event')).toBe(false);
    // D11 (plan-2464 4a): an owner that left mid-run makes the run incomplete, so its snapshot is refused by
    // name until the reset. The state the removal left behind is proven consistent by the lines above.
    expect(() => w.runner.fullSnapshot()).toThrow('des-run-incomplete');
  });

  it.each(['tick', 'step', 'async-ff'] as const)('keeps cycle and trailing callbacks inside the %s operation', async path => {
    const w = cycleRunnerFixture({ end: 1 }), features = new FeatureLoader(null), freed = vi.fn();
    let stepped = false, removed = false, unregister = () => {};
    unregister = features.addRunHook('cycle-operation', { prepare(run) {
      run.own(freed);
      run.events.registerCycleParticipant('cycle.operation', 1, {
        step: () => { stepped = true; },
        alive: () => {
          if (stepped && !removed) { removed = true; unregister(); expect(freed).not.toHaveBeenCalled(); }
          return true;
        },
      });
    } });
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: w.scene, host: w.host, runHooks: features.runHooks }, desRunnerFactory: () => w.runner,
    });
    kernels.push(kernel); kernel.setMode('des');
    if (path === 'tick') { w.runner.setSubMode('animated'); w.runner.tick(0.02); }
    else if (path === 'step') w.runner.step();
    else await w.runner.runFastForward();
    expect(stepped).toBe(true); expect(removed).toBe(true); expect(freed).toHaveBeenCalledOnce();
    expect(Reflect.get(w.runner, 'cycleOwners').has('cycle.operation')).toBe(false);
    expect(w.pending()).toEqual([]);
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
  });

  it.each(['commit', 'finalize'] as const)('retains the replacement run after restore %s failure', stage => {
    const w = world(), released: number[] = [], participants: object[] = [];
    let attempts = 0, fail = false;
    w.ctx.registerRunPreparation('restore-recovery', { prepare(run) {
      const generation = ++attempts, owner = { value: 0 };
      run.own(() => { released.push(generation); });
      const participant = { readSet: () => [], dueTime: () => 10, settle: () => false };
      participants.push(participant);
      run.events.registerEventParticipant('recovery.fixed', 1, participant);
      const state: Snapshottable = {
        key: 'recovery.state', version: 1, owner, stateKeys: ['value'],
        capture: () => owner.value, validate: () => [], prepare: value => value,
        commit: value => { if (fail && stage === 'commit') throw new Error('restore commit failure'); owner.value = Number(value); },
        onRestore: () => { if (fail && stage === 'finalize') throw new Error('restore finalize failure'); },
      };
      run.events.registerSnapshotProvider('recovery.provider', () => [state]);
    } });
    w.kernel.setMode('des');
    const snapshot = w.runner.fullSnapshot(); fail = true;
    try { w.runner.restoreFull(snapshot); throw new Error('restore unexpectedly succeeded'); }
    catch (error) { expect(error).toMatchObject({ code: 'des-restore-commit-failed', status: 'corrupt' }); }
    expect(attempts).toBe(2); expect(released).toEqual([1]);
    expect(guardedOriginal(Reflect.get(w.runner, 'eventOwners').get('recovery.fixed').p)).toBe(participants[1]);
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(guardedOriginal(Reflect.get(settle, 'participants').get('recovery.fixed').p)).toBe(participants[1]);
    expect(settle.stateProblems(settle.run)).toEqual([]);
    expect(settle.run.dues.has('recovery.fixed')).toBe(true);
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
    fail = false;
    expect(() => w.runner.fullSnapshot()).not.toThrow();
    w.runner.reset(); expect(attempts).toBe(3); expect(released).toEqual([1, 2]);
  });

  it('releases pending old scopes immediately when a scheduled callback resets the runner', () => {
    const w = world(), released: number[] = [], oldReleased = vi.fn();
    let attempts = 0;
    const unregister = w.ctx.registerRunPreparation('removed-in-callback', { prepare(run) {
      run.own(oldReleased);
      run.events.registerEventParticipant('removed.fixed', 1, { readSet: () => [], dueTime: () => 10, settle: () => false });
    } });
    w.ctx.registerRunPreparation('replacement-in-callback', { prepare(run) {
      const generation = ++attempts;
      run.own(() => { released.push(generation); });
      run.events.registerEventParticipant('replacement.fixed', 2, { readSet: () => [], dueTime: () => 20, settle: () => false });
    } });
    w.kernel.setMode('des');
    const callback = w.runner.scheduleCallback(0, () => {
      unregister(); expect(oldReleased).not.toHaveBeenCalled();
      w.runner.reset();
      expect(oldReleased).toHaveBeenCalledOnce(); expect(released).toEqual([1]);
      expect(Reflect.get(w.runner, 'eventOwners').has('replacement.fixed')).toBe(true);
    }, { origin: { owner: 'test', kind: 'ui' } });
    w.runner.fireCallback(callback.generation, callback.key);
    expect(attempts).toBe(2); expect(released).toEqual([1]);
    expect(Reflect.get(w.runner, 'eventOwners').has('removed.fixed')).toBe(false);
    expect(Reflect.get(w.runner, 'eventOwners').has('replacement.fixed')).toBe(true);
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'pendingClose').size).toBe(0);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });

  it.each(['readSet', 'dueTime'] as const)('releases an in-flight %s registration before resetting and keeps its replacement', callback => {
    const w = world(), released: number[] = [];
    let attempts = 0, first!: SimRunPreparation;
    const replacement = { readSet: () => [], dueTime: () => 30, settle: () => false };
    w.ctx.registerRunPreparation('in-flight-reset', { prepare(run) {
      const generation = ++attempts; first ??= run;
      run.own(() => { released.push(generation); });
      if (generation > 1) run.events.registerEventParticipant('in-flight.fixed', 1, replacement);
    } });
    w.kernel.setMode('des');
    expect(() => first.events.registerEventParticipant('in-flight.fixed', 1, {
      readSet: () => { if (callback === 'readSet') w.runner.reset(); return []; },
      dueTime: () => { if (callback === 'dueTime') w.runner.reset(); return 20; }, settle: () => false,
    })).not.toThrow();
    expect(attempts).toBe(2); expect(released).toEqual([1]);
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(guardedOriginal(Reflect.get(w.runner, 'eventOwners').get('in-flight.fixed').p)).toBe(replacement);
    expect(guardedOriginal(Reflect.get(settle, 'participants').get('in-flight.fixed').p)).toBe(replacement);
    expect(settle.run.dues.get('in-flight.fixed')?.t).toBe(30);
    expect(settle.stateProblems(settle.run)).toEqual([]);
    expect(() => first.events.wake('in-flight.fixed')).toThrow('closed');
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });

  it('sweeps prepared remnants before both manager reset and disposal, then reuses the ID', () => {
    const w = world(), released = vi.fn(), pending = deferred();
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    const prepare = (run: SimRunPreparation) => {
      run.own(released);
      run.events.registerEventParticipant('residual.fixed', 1, { readSet: () => [], dueTime: () => 100, settle: () => false });
      run.events.registerSnapshotProvider('residual.provider', () => []);
      run.events.registerSnapshotGate!('residual.gate', { check: () => null, whenClear: () => pending.promise });
      run.events.registerResetHook('residual.reset', () => {});
      run.events.holdProgress!(pending.promise);
    };
    let unregister = w.ctx.registerRunPreparation('residual-owner', { prepare });
    w.kernel.setMode('des');
    const inject = () => {
      unregister();
      // Simulate work planned after an uncovered early scope close.
      const handle = w.manager.scheduleEventByIndex(100, ACTION_INDEX.get('Core.Due')!, -1, -1, 0, { participant: 'residual.fixed' });
      settle.run.dues.set('residual.fixed', { t: 100, handle });
      settle.run.image.set('residual.fixed', new Map());
      settle.run.batches.set('residual.fixed', []); settle.run.dirty.push('residual.fixed');
      expect(settle.stateProblems(settle.run)).toContain("unknown participant 'residual.fixed'");
      return handle;
    };
    let staleHandle = inject();
    const clean = () => {
      expect(settle.run.dues.has('residual.fixed')).toBe(false);
      expect(settle.run.image.has('residual.fixed')).toBe(false);
      expect(settle.run.batches.has('residual.fixed')).toBe(false);
      expect(settle.run.dirty).not.toContain('residual.fixed');
      expect(w.manager.getEventQueueSnapshot().some(event => event.id === staleHandle && !event.cancelled)).toBe(false);
      for (const field of ['eventOwners', '_snapshotProviders', 'snapshotGates', 'resetHooks'])
        expect([...Reflect.get(w.runner, field).keys()].some((id: string) => id.startsWith('residual.'))).toBe(false);
      expect(Reflect.get(w.runner, '_cycleOwnersBarrier')).toBeNull();
    };
    unregister = w.ctx.registerRunPreparation('residual-owner', { prepare });
    const reset = w.manager.reset.bind(w.manager);
    const resetSpy = vi.spyOn(w.manager, 'reset').mockImplementation(() => { clean(); reset(); });
    expect(() => w.runner.reset()).not.toThrow(); resetSpy.mockRestore();
    expect(Reflect.get(w.runner, 'eventOwners').has('residual.fixed')).toBe(true);
    expect(released).toHaveBeenCalledOnce();
    staleHandle = inject();
    const dispose = w.manager.dispose.bind(w.manager);
    const disposeSpy = vi.spyOn(w.manager, 'dispose').mockImplementation(() => { clean(); dispose(); });
    w.runner.dispose(); disposeSpy.mockRestore(); clean();
    expect(released).toHaveBeenCalledTimes(2);
  });

  it('N11: a refresh whose readSet() resets the runner leaves the replacement run untouched', () => {
    const w = world(), store = w.signalStore;
    store.set('n11.old', 1); store.set('n11.new', 2); store.set('n11.refresh', 3);
    let attempts = 0, first!: SimRunPreparation;
    const replacement = { readSet: () => ['n11.new'], dueTime: () => 30, settle: () => false };
    w.ctx.registerRunPreparation('n11-owner', { prepare(run) {
      const generation = ++attempts; first ??= run;
      run.events.registerEventParticipant('n11.fixed', 1,
        generation === 1 ? { readSet: () => ['n11.old'], dueTime: () => 20, settle: () => false } : replacement);
    } });
    w.kernel.setMode('des');
    let resetOnce = true;
    expect(() => first.events.refreshEventParticipant!('n11.fixed', {
      readSet: () => { if (resetOnce) { resetOnce = false; w.runner.reset(); } return ['n11.refresh']; },
      dueTime: () => 40, settle: () => false,
    })).not.toThrow();
    expect(attempts).toBe(2);
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    const entry = Reflect.get(settle, 'participants').get('n11.fixed');
    expect(guardedOriginal(entry.p)).toBe(replacement);
    expect([...entry.reads]).toEqual(['n11.new']);
    expect([...settle.run.image.get('n11.fixed')!.keys()]).toEqual(['n11.new']);
    expect(settle.run.dues.get('n11.fixed')?.t).toBe(30);
    expect(settle.stateProblems(settle.run)).toEqual([]);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });

  it.each(['reset', 'dispose'] as const)('N12: a prepared settle overflow leaves no problem after %s', path => {
    clearAllProblems();
    const w = world();
    w.ctx.registerRunPreparation('n12-owner', { prepare(run) {
      run.events.registerEventParticipant('n12.fixed', 1, { readSet: () => [], dueTime: () => null, settle: () => true });
      run.events.wake('n12.fixed');
    } });
    w.kernel.setMode('des');
    for (let i = 0; i < 8 && !getProblem('des-settle-overflow:n12.fixed'); i++) w.kernel.tick(0.01);
    expect(getProblem('des-settle-overflow:n12.fixed')).toBeDefined();
    if (path === 'reset') w.runner.reset(); else w.runner.dispose();
    expect(getProblem('des-settle-overflow:n12.fixed')).toBeUndefined();
  });

  it('N13: without a preparation, a cycle registration whose alive() clears the run still syncs like origin/main', () => {
    const w = cycleRunnerFixture();
    let keep = true; // armIfAlive() short-circuits on the first live participant
    w.runner.simEvents.registerCycleParticipant('keep-cycle', 0, { step() {}, alive: () => keep });
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: w.scene, host: w.host }, desRunnerFactory: () => w.runner,
    });
    kernels.push(kernel); kernel.setMode('des');
    expect(Reflect.get(w.runner, '_runPreparation').run).toBeUndefined();
    keep = false;
    // _syncCycleOwners is captured once by the facade; its first step is observable on the instance.
    const sync = vi.spyOn(w.runner as unknown as { _syncGripOwner(): void }, '_syncGripOwner');
    let cleared = false;
    w.runner.simEvents.registerCycleParticipant('n13.cycle', 1, { step() {}, alive: () => {
      if (!cleared) { cleared = true; w.runner.clearMUs(); }
      return true;
    } });
    expect(cleared).toBe(true);
    expect(sync).toHaveBeenCalled();
  });

});

// plan-2464 4a S1-E4 (brief 2i): ONE structural run guard around every user callback of a prepared
// participant. For each callback kind, the run-1 owner's callback calls runner.reset() exactly once
// (when armed); the replacement run registers the SAME id with different values. The entry that
// reached the callback must end per its semantics and leave the replacement run untouched.
describe('structural run guard for prepared callbacks', () => {
  const lifecycleRows = [['onMuSpawned', 'createMU'], ['onMuRetired', 'tick'], ['onMuArrived', 'tick'], ['onMuDeparted', 'tick']] as const;
  it.each(lifecycleRows.flatMap(([callback, entry]) => [false, true].map(thenThrow => [callback, entry, thenThrow] as const)))
  ('lifecycle %s reached through %s (then throw: %s) leaves the replacement run untouched', (callback, entry, thenThrow) => {
    const w = world(), released: number[] = [];
    let generation = 0, armed = false, fired = 0;
    w.ctx.registerRunPreparation('guard-lifecycle', { prepare(run) {
      const g = ++generation;
      run.own(() => { released.push(g); });
      run.events[callback]!('#guard/Listener', () => {
        if (!armed) return;
        armed = false; fired++; w.runner.reset();
        if (thenThrow) throw new Error('lifecycle callback failed after reset');
      });
    } });
    w.kernel.setMode('des'); armed = true;
    let outcome: unknown;
    try { outcome = entry === 'createMU' ? w.runner.createMU() : w.runner.tick(0.5); }
    catch (error) { outcome = error; }
    expect(fired).toBe(1); expect(generation).toBe(2); expect(released).toEqual([1]);
    if (entry === 'createMU') {
      expect(outcome).toBeInstanceOf(Error); expect(outcome).not.toBeInstanceOf(RunReleasedSignal);
      expect(String(outcome)).toMatch(/DES run was released during createMU.*guard-lifecycle.*replacement run is untouched/);
    } else expect(outcome).toBeUndefined();
    const manager = w.runner.getManager();
    expect(manager.currentTime).toBe(0); expect(manager.getMU(0)).not.toBeNull();
    expect(manager.isPaused).toBe(false); expect(Reflect.get(w.runner, '_actionFailure')).toBe(false);
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
    expect(w.runner.incompleteRunOwners).toEqual([]);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });

  afterEach(() => { setRunGuardEnabledForTests(true); });

  type EventCallback = 'readSet' | 'dueTime' | 'settle' | 'onSettleOverflow' | 'holdsRun' | 'startPass';
  type EventEntry = 'register' | 'refresh' | 'tick' | 'reset' | 'action';

  // `thenThrow` (review 8 finding 1): the callback resets and THEN throws an ordinary error. The
  // guard must turn that exit into the signal as well, so the error reaches no failure path of the
  // replacement run (step -> _actionFailed -> fail() released the replacement before the fix).
  const USER_FAILURE = 'guard user failure after reset';
  // `getter` (review 9 finding 1): the optional members `onSettleOverflow` / `holdsRun` are GETTERS
  // that run the armed user code when READ (and return a plain function), not when called. The
  // guard reads them once at registration, inside the guard; before review 9 the presence test
  // `if (p.holdsRun)` ran that getter outside it. Entry `action`: a DES event action (a scheduled
  // callback) registers the participant through the prepared facade during a tick, so an ordinary
  // error escaping the guard would reach `step`/tick -> `_actionFailed` on the replacement run.
  function eventGuardRun(callback: EventCallback, entry: EventEntry, guarded = true, thenThrow = false, getter = false) {
    setRunGuardEnabledForTests(guarded);
    const w = world(), store = w.signalStore, settle = Reflect.get(w.runner, 'settle') as SettleController;
    const participants: Record<string, EventParticipant> = {}, released: number[] = [];
    let generation = 0, armed = false, fired = 0, first!: SimRunPreparation;
    const fire = (name: EventCallback) => {
      if (!armed || name !== callback) return;
      armed = false; fired++; w.runner.reset();
      if (thenThrow) throw new Error(USER_FAILURE);
    };
    const make = (key: string, due: number): EventParticipant => {
      store.set(`guard.${key}`, due);
      const p: EventParticipant & { readonly startPass: boolean } = {
        readSet: () => { fire('readSet'); return [`guard.${key}`]; },
        dueTime: () => { fire('dueTime'); return due; },
        settle: () => { fire('settle'); return callback === 'onSettleOverflow' && key === 'g1'; },
        get startPass() { fire('startPass'); return true; },
      };
      if (getter) {
        Object.defineProperties(p, {
          onSettleOverflow: { enumerable: true, get: () => { fire('onSettleOverflow'); return () => {}; } },
          holdsRun: { enumerable: true, get: () => { fire('holdsRun'); return () => false; } },
        });
      } else {
        p.onSettleOverflow = () => { fire('onSettleOverflow'); };
        p.holdsRun = () => { fire('holdsRun'); return false; };
      }
      participants[key] = p;
      return p;
    };
    w.ctx.registerRunPreparation('guard-owner', { prepare(run) {
      const g = ++generation; first ??= run;
      run.own(() => { released.push(g); });
      if ((entry === 'register' || entry === 'action') && g === 1) return;
      run.events.registerEventParticipant('guard.fixed', 1, make(`g${g}`, 10 * g));
      run.events.wake('guard.fixed');
    } });
    w.kernel.setMode('des');
    let outcome: unknown;
    armed = true;
    try {
      if (entry === 'register') outcome = first.events.registerEventParticipant('guard.fixed', 1, make('g1', 10));
      else if (entry === 'refresh') outcome = first.events.refreshEventParticipant!('guard.fixed', make('refresh', 15));
      else if (entry === 'reset') outcome = w.runner.reset();
      else {
        if (entry === 'action') {
          w.runner.scheduleCallback(0, () => { first.events.registerEventParticipant('guard.fixed', 1, make('g1', 10)); },
            { origin: { owner: 'test', kind: 'ui' } });
        }
        for (let i = 0; i < 40 && !fired; i++) outcome = w.kernel.tick(0.01);
      }
    } catch (error) { outcome = error; }
    // Named violations; the guarded run must produce none, the unguarded counter-check some.
    const problems: string[] = [];
    const last = generation, expected = participants[`g${last}`];
    if (fired !== 1) problems.push(`callback fired ${fired} times`);
    if (last < 2) problems.push('no replacement run');
    if (outcome instanceof Error) problems.push(`entry threw: ${outcome.message}`);
    if (entry === 'register' && typeof outcome !== 'function') problems.push('registration returned no release handle');
    if (typeof outcome === 'function') (outcome as () => void)();  // the handle of a released run is a no-op
    const owner = Reflect.get(w.runner, 'eventOwners').get('guard.fixed');
    const bound = Reflect.get(settle, 'participants').get('guard.fixed');
    if (!owner || guardedOriginal(owner.p) !== expected) problems.push('runner owner is not the replacement participant');
    if (!bound || guardedOriginal(bound.p) !== expected) problems.push('settle participant is not the replacement participant');
    if ([...bound?.reads ?? []].join() !== `guard.g${last}`) problems.push(`settle read set ${[...bound?.reads ?? []]}`);
    const image = settle.run.image.get('guard.fixed');
    if ([...image?.keys() ?? []].join() !== `guard.g${last}`) problems.push(`process image ${[...image?.keys() ?? []]}`);
    if (settle.run.dues.get('guard.fixed')?.t !== 10 * last) problems.push(`due ${settle.run.dues.get('guard.fixed')?.t}`);
    const batches = settle.run.batches.get('guard.fixed');
    if (!batches || batches.some(batch => [...batch.keys()].some(name => name !== `guard.g${last}`))) problems.push('batches');
    problems.push(...settle.stateProblems(settle.run));
    if (released.join() !== Array.from({ length: last - 1 }, (_, i) => i + 1).join()) problems.push(`released ${released}`);
    if (Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth') !== 0) problems.push('operation depth');
    if (Reflect.get(w.runner, '_actionFailure')) problems.push('replacement marked as action failure');
    if ((Reflect.get(w.runner, 'manager') as DESManager).isPaused) problems.push('replacement paused');
    // The fixture's own info problem (source pose) is not run state; errors and warnings are.
    for (const problem of getProblems()) if (problem.severity !== 'info') problems.push(`problem ${problem.id}`);
    try { w.runner.fullSnapshot(); } catch (error) { problems.push(`fullSnapshot: ${String(error)}`); }
    return problems;
  }

  it.each([
    ['readSet', 'register'], ['dueTime', 'register'], ['readSet', 'refresh'], ['dueTime', 'refresh'],
    ['settle', 'tick'], ['dueTime', 'tick'], ['onSettleOverflow', 'tick'], ['holdsRun', 'tick'], ['startPass', 'reset'],
  ] as const)('event participant %s reached through %s leaves the replacement run untouched', (callback, entry) => {
    expect(eventGuardRun(callback, entry)).toEqual([]);
  });

  it.each([
    ['readSet', 'register'], ['dueTime', 'register'], ['readSet', 'refresh'], ['dueTime', 'refresh'],
    ['settle', 'tick'], ['dueTime', 'tick'], ['onSettleOverflow', 'tick'], ['holdsRun', 'tick'], ['startPass', 'reset'],
  ] as const)('event participant %s reached through %s: reset() and then throw leaves the replacement run untouched', (callback, entry) => {
    expect(eventGuardRun(callback, entry, true, true)).toEqual([]);
  });

  // Review 9 finding 1: every optional member as a GETTER that resets (and then throws) when read.
  // `startPass` stays a call-time getter (read inside the guard at the start pass, see the guard
  // module), so its row is reached through `reset`; the optional functions are read once at
  // registration, reached directly through the facade and from inside a DES event action.
  it.each([
    ['onSettleOverflow', 'register'], ['holdsRun', 'register'], ['onSettleOverflow', 'action'], ['holdsRun', 'action'],
    ['startPass', 'reset'],
  ].flatMap(([callback, entry]) => [false, true].map(thenThrow => [callback, entry, thenThrow] as const)))
  ('event participant %s getter reached through %s (then throw: %s) leaves the replacement run untouched', (callback, entry, thenThrow) => {
    expect(eventGuardRun(callback as EventCallback, entry as EventEntry, true, thenThrow, true)).toEqual([]);
  });

  it('counter-check: a guarded callback that throws WITHOUT releasing its run rethrows the error unchanged', () => {
    const w = world(), failure = new Error('ordinary failure');
    let first!: SimRunPreparation;
    w.ctx.registerRunPreparation('guard-plain', { prepare(run) { first ??= run; } });
    w.kernel.setMode('des');
    let caught: unknown;
    try {
      first.events.registerEventParticipant('guard.plain', 1, {
        readSet: () => { throw failure; }, dueTime: () => null, settle: () => false,
      });
    } catch (error) { caught = error; }
    expect(caught).toBe(failure);
  });

  it.each(['register', 'refresh'] as const)('counter-check: without the guard a readSet reached through %s corrupts the replacement', entry => {
    // The guard, not a point check, is what keeps the replacement intact.
    const problems = eventGuardRun('readSet', entry, false);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).toMatch(entry === 'register' ? /settle participant is not the replacement/ : /process image/);
  });

  type CycleCallback = 'step' | 'alive' | 'reset';
  type CycleEntry = 'tick' | 'register' | 'core reset' | 'action';
  const cycleRows = [['step', 'tick'], ['alive', 'tick'], ['alive', 'register'], ['reset', 'core reset']] as const;
  it.each([...cycleRows.map(([c, e]) => [c, e, false] as const), ...cycleRows.map(([c, e]) => [c, e, true] as const)])
  ('cycle participant %s reached through %s (then throw: %s) leaves the replacement run untouched', (callback: CycleCallback, entry, thenThrow) => {
    cycleGuardRun(callback, entry, thenThrow);
  });

  // Review 9 finding 1: the optional `reset` as a GETTER that resets (and then throws) when read -
  // read once at registration inside the guard, directly through the facade and from a DES action.
  it.each((['register', 'action'] as const).flatMap(entry => [false, true].map(thenThrow => [entry, thenThrow] as const)))
  ('cycle participant reset getter reached through %s (then throw: %s) leaves the replacement run untouched', (entry, thenThrow) => {
    cycleGuardRun('reset', entry, thenThrow, true);
  });

  function cycleGuardRun(callback: CycleCallback, entry: CycleEntry, thenThrow: boolean, getter = false) {
    const w = cycleRunnerFixture(), features = new FeatureLoader(null);
    const participants: Record<number, CycleParticipant> = {}, released: number[] = [];
    let generation = 0, armed = false, fired = 0, first!: SimRunPreparation;
    const fire = (name: CycleCallback) => {
      if (!armed || name !== callback) return;
      armed = false; fired++; w.runner.reset();
      if (thenThrow) throw new Error(USER_FAILURE);
    };
    const make = (g: number): CycleParticipant => {
      const p: CycleParticipant = { step: () => { fire('step'); }, alive: () => { fire('alive'); return true; } };
      if (getter) Object.defineProperty(p, 'reset', { enumerable: true, get: () => { fire('reset'); return () => {}; } });
      else p.reset = () => { fire('reset'); };
      return (participants[g] = p);
    };
    features.addRunHook('guard-cycle', { prepare(run) {
      const g = ++generation; first ??= run;
      run.own(() => { released.push(g); });
      if ((entry !== 'register' && entry !== 'action') || g > 1) run.events.registerCycleParticipant('guard.cycle', 1, make(g));
    } });
    const kernel = new SimulationKernel({
      continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
      topology: { root: w.scene, host: w.host, runHooks: features.runHooks }, desRunnerFactory: () => w.runner,
    });
    kernels.push(kernel); kernel.setMode('des');
    w.runner.setSubMode('animated');
    armed = true;
    let outcome: unknown;
    if (entry === 'register') outcome = first.events.registerCycleParticipant('guard.cycle', 1, make(1));
    else if (entry === 'core reset') outcome = w.core!.desHost.resetCycleParticipants!();
    else {
      if (entry === 'action') {
        w.runner.scheduleCallback(0, () => { first.events.registerCycleParticipant('guard.cycle', 1, make(1)); },
          { origin: { owner: 'test', kind: 'ui' } });
      }
      for (let i = 0; i < 20 && !fired; i++) outcome = w.runner.tick(0.02);
    }
    expect(fired).toBe(1); expect(generation).toBeGreaterThanOrEqual(2);
    if (entry === 'register') { expect(outcome).toBeTypeOf('function'); (outcome as () => void)(); }
    else expect(outcome).toBeUndefined();
    const last = generation;
    expect(guardedOriginal(Reflect.get(w.runner, 'cycleOwners').get('guard.cycle').p)).toBe(participants[last]);
    const cycle = Reflect.get(w.runner, 'cycle');
    expect(guardedOriginal(Reflect.get(cycle, 'participants').get('guard.cycle').p)).toBe(participants[last]);
    expect(cycle.run.armed).toBe(true); expect(w.pending()).toHaveLength(1);
    expect(released).toEqual(Array.from({ length: last - 1 }, (_, i) => i + 1));
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
    expect(Reflect.get(w.runner, '_actionFailure')).toBe(false);
    expect((Reflect.get(w.runner, 'manager') as DESManager).isPaused).toBe(false);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  }

  type SnapshotCallback = 'provider' | 'check' | 'whenClear' | 'hook';
  const snapshotRows = [['provider', 'fullSnapshot'], ['check', 'fullSnapshot'], ['whenClear', 'fullSnapshot'],
    ['whenClear', 'whenCycleOwnersReady'], ['hook', 'reset']] as const;
  it.each([...snapshotRows.map(([c, e]) => [c, e, false] as const), ...snapshotRows.map(([c, e]) => [c, e, true] as const)])
  ('snapshot %s reached through %s (then throw: %s) leaves the replacement run untouched', async (callback: SnapshotCallback, entry, thenThrow) => {
    const w = world(), released: number[] = [], calls: Array<[string, number]> = [];
    const providers: Record<number, SnapshotProvider> = {};
    let generation = 0, armed = false, fired = 0;
    const fire = (name: SnapshotCallback) => {
      if (!armed || name !== callback) return;
      armed = false; fired++; w.runner.reset();
      if (thenThrow) throw new Error(USER_FAILURE);
    };
    w.ctx.registerRunPreparation('guard-snapshot', { prepare(run) {
      const g = ++generation;
      run.own(() => { released.push(g); });
      run.events.registerSnapshotProvider('guard.provider', providers[g] = () => { calls.push(['provider', g]); fire('provider'); return []; });
      run.events.registerSnapshotGate!('guard.gate', {
        check: () => {
          calls.push(['check', g]); fire('check');
          return armed && callback === 'whenClear' ? { code: 'guard-refusal', detail: `run ${g} refuses` } : null;
        },
        whenClear: () => { calls.push(['whenClear', g]); fire('whenClear'); return Promise.resolve(); },
      });
      run.events.registerResetHook('guard.hook', () => { calls.push(['hook', g]); fire('hook'); });
    } });
    w.kernel.setMode('des');
    calls.length = 0; armed = true;
    let outcome: unknown;
    try {
      if (entry === 'fullSnapshot') outcome = w.runner.fullSnapshot();
      else if (entry === 'reset') outcome = w.runner.reset();
      else outcome = await w.runner.whenCycleOwnersReady();
    } catch (error) { outcome = error; }
    expect(fired).toBe(1);
    const last = generation;
    if (entry === 'fullSnapshot') {
      // An entry with a result never returns one taken from the released run.
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).toMatch(/DES run was released during fullSnapshot by 'guard-snapshot'.*replacement run is untouched/);
      expect(outcome).not.toBeInstanceOf(RunReleasedSignal);
      expect(String(outcome)).not.toContain(USER_FAILURE);
    } else expect(outcome).toBeUndefined();
    if (callback === 'hook') {
      // The nested reset ran the replacement's hook; the released reset did not continue its loop.
      expect(calls.filter(([kind]) => kind === 'hook')).toEqual([['hook', last - 1], ['hook', last]]);
    }
    expect(guardedOriginal(Reflect.get(w.runner, '_snapshotProviders').get('guard.provider'))).toBe(providers[last]);
    for (const field of ['_snapshotProviders', 'snapshotGates', 'resetHooks'])
      expect([...Reflect.get(w.runner, field).keys()].filter((id: string) => id.startsWith('guard.'))).toHaveLength(1);
    expect(released).toEqual(Array.from({ length: last - 1 }, (_, i) => i + 1));
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    expect(settle.stateProblems(settle.run)).toEqual([]);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
    calls.length = 0;
    expect(() => w.runner.fullSnapshot()).not.toThrow();
    Reflect.get(w.runner, 'resetHooks').get('guard.hook')();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(([, g]) => g === last)).toBe(true);
  });

  // Review 8 finding 2: event ids restart at 0 after a reset, so the replacement run can schedule an
  // event under the id of the old event still being dispatched. The old dispatch's cleanup
  // (`onEventConsumed`, MU pending counts, retirements) must not act on that new event.
  it('a settle dispatch that resets keeps the tween mapping of a replacement event with the reused id', () => {
    const w = world(), manager = Reflect.get(w.runner, 'manager') as DESManager;
    const queue = Reflect.get(manager, 'queue') as DESEventQueue;
    const settle = Reflect.get(w.runner, 'settle') as SettleController;
    const eventTweens = Reflect.get(w.runner, '_eventTweens') as Map<number, unknown[]>;
    let generation = 0, armed = false, fired = 0, oldId = -1, dispatching = -1;
    const marker: unknown[] = [];
    const dequeue = queue.dequeue.bind(queue);
    vi.spyOn(queue, 'dequeue').mockImplementation(() => { const e = dequeue(); if (e) dispatching = e.id; return e; });
    w.ctx.registerRunPreparation('reuse-owner', { prepare(run) {
      const g = ++generation;
      run.events.registerEventParticipant('reuse.fixed', 1, {
        readSet: () => [], dueTime: () => null,
        settle: () => {
          if (!armed || g !== 1) return false;
          armed = false; fired++; oldId = dispatching;
          w.runner.reset();
          // Test access: the tween mapping the replacement attaches to its event under the reused id
          // (here the replacement's own Core.Settle, re-requested while this settle unwinds).
          eventTweens.set(oldId, marker);
          return false;
        },
      });
      run.events.wake('reuse.fixed');
    } });
    w.kernel.setMode('des');
    // Re-arm a settle of run 1 so the armed callback runs inside a Core.Settle dispatch.
    armed = true;
    (Reflect.get(settle, 'markDirty') as (id: string) => void).call(settle, 'reuse.fixed'); settle.requestSettle();
    for (let i = 0; i < 40 && !fired; i++) w.kernel.tick(0.01);
    expect(fired).toBe(1); expect(generation).toBe(2);
    expect(oldId).toBeGreaterThanOrEqual(0);
    // The replacement really scheduled an event under the old id, and the old dispatch's finally
    // left that event and its mapping alone ...
    expect(manager.getEventQueueSnapshot().map(e => e.id)).toContain(oldId);
    expect(eventTweens.get(oldId)).toBe(marker);
    expect(settle.stateProblems(settle.run)).toEqual([]);
    expect(Reflect.get(w.runner, '_actionFailure')).toBe(false);
    // ... and the replacement event dispatches normally: its OWN consumption drops the mapping.
    for (let i = 0; i < 400 && manager.getEventQueueSnapshot().some(e => e.id === oldId); i++) w.kernel.tick(0.01);
    expect(manager.getEventQueueSnapshot().some(e => e.id === oldId)).toBe(false);
    expect(eventTweens.has(oldId)).toBe(false);
    expect(manager.totalEventsProcessed).toBeGreaterThan(0);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });

  // Review 8 finding 3: `_finishFf(true)` -> run-complete check -> prepared `holdsRun()` resets and
  // starts a NEW fast-forward. The old finish's finally must leave the new FF's multiplier and
  // processing target alone; it only completes its own promise (with false).
  it('a new fast-forward started from holdsRun keeps its multiplier and processing target', async () => {
    const w = world(), manager = Reflect.get(w.runner, 'manager') as DESManager;
    let generation = 0, fired = 0, next: Promise<boolean> | null = null;
    const hold = deferred();
    w.ctx.registerRunPreparation('ff-owner', { prepare(run) {
      const g = ++generation;
      run.events.registerEventParticipant('ff.fixed', 1, {
        readSet: () => [], dueTime: () => null, settle: () => false,
        holdsRun: () => {
          // Only inside the finishing `_finishFf` of run 1: FF already inactive, its promise taken.
          if (g !== 1 || fired || Reflect.get(w.runner, '_ffActive') || Reflect.get(w.runner, '_ffResolve')
            || Reflect.get(w.runner, '_ffProgress') !== 1) return false;
          fired++;
          w.runner.reset();
          w.runner.setMultiplier(9);
          // Test access: hold the new FF at its progress barrier so it is still in flight when the
          // old finish unwinds (without it, its first slice would already finish synchronously).
          Reflect.set(w.runner, '_scriptBarrier', hold.promise);
          next = w.runner.runFastForward({ untilSimTime: 50 });
          return false;
        },
      });
    } });
    w.kernel.setMode('des');
    manager.duration = 100;   // FF to the end: _finishFf(true) -> _checkRunComplete() -> settle.isResting() -> holdsRun()
    w.runner.setMultiplier(2);
    const first = await w.runner.runFastForward({ untilSimTime: 100 });
    expect(fired).toBe(1); expect(generation).toBe(2);
    expect(first).toBe(false);                       // the old caller completes locally
    expect(next).not.toBeNull();
    // The replacement's FF is untouched by the old finish.
    expect(w.runner.multiplier).toBe(9);
    expect(Reflect.get(manager, '_processingTarget')).toBe(50);
    expect(Reflect.get(w.runner, '_ffActive')).toBe(true);
    expect((Reflect.get(w.runner, '_ffTarget') as { time: number }).time).toBe(50);
    expect(Reflect.get(w.runner, '_ffResolve')).not.toBeNull();
    expect(manager.isPaused).toBe(false);
    Reflect.set(w.runner, '_scriptBarrier', null); hold.resolve();
    await expect(next!).resolves.toBe(true);
    expect(manager.currentTime).toBe(50);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
  });

  // Review 9, checkpoint path: autosave -> manager `onCheckpoint` -> snapshot -> prepared gate
  // `check()` resets -> RunReleasedSignal. Whether the hook swallows the signal (as the Private
  // checkpoint controller's snapshot catch did) or lets it pass, the OLD loop call must not dispatch
  // an event of the replacement run nor move its clock, and the manager must not log the signal as
  // a failing hook (it unwinds to the outermost runner operation).
  it.each(['swallow', 'pass'] as const)('a checkpoint snapshot that resets (hook: %s) processes no event of the replacement run', async hook => {
    const w = world(), manager = Reflect.get(w.runner, 'manager') as DESManager;
    let generation = 0, armed = false, fired = 0;
    const replacementState = () => ({
      events: manager.totalEventsProcessed, time: manager.currentTime,
      queue: JSON.stringify(manager.getEventQueueSnapshot()),
    });
    let atReset: ReturnType<typeof replacementState> | null = null;
    w.ctx.registerRunPreparation('ckpt-owner', { prepare(run) {
      const g = ++generation;
      run.events.registerSnapshotGate!('ckpt.gate', {
        check: () => {
          if (!armed || g !== 1) return null;
          armed = false; fired++;
          w.runner.reset();
          atReset = replacementState();   // the replacement run as its own start left it
          return null;
        },
        whenClear: () => Promise.resolve(),
      });
    } });
    w.kernel.setMode('des');
    manager.duration = 1e6;
    // A model event beyond the boundary keeps the checkpoint from being dropped as an orphan.
    w.runner.scheduleCallback(100, () => {}, { origin: { owner: 'test', kind: 'ui' } });
    manager.scheduleCheckpoint(5);
    manager.onCheckpoint = () => {
      if (hook === 'pass') { w.runner.fullSnapshot(); return; }
      try { w.runner.fullSnapshot(); } catch { /* the old controller swallowed every snapshot error */ }
    };
    armed = true;
    await w.runner.runFastForward({ untilSimTime: 50 });
    manager.onCheckpoint = null;
    expect(fired).toBe(1); expect(generation).toBe(2);
    expect(atReset).not.toBeNull();
    // The replacement already had events of its own at t >= 0; none was processed by the old call.
    expect(JSON.parse(atReset!.queue)).not.toEqual([]);
    expect(replacementState()).toEqual(atReset);
    expect(console.error).not.toHaveBeenCalledWith('[DESManager] onCheckpoint hook threw:', expect.anything());
    expect(Reflect.get(w.runner, '_actionFailure')).toBe(false);
    expect(manager.isPaused).toBe(false);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });
  // Review 10 finding 1: each optional member is read on its own and the generation is checked right
  // after EACH read. The first getter resets and RETURNS normally; the second getter (user code, here
  // armed to change the replacement run's queue) must not run at all, and the replacement stays as
  // its reset left it.
  it('an optional-member getter that resets and returns normally stops the registration before the next getter', () => {
    const w = world(), manager = Reflect.get(w.runner, 'manager') as DESManager;
    let generation = 0, first!: SimRunPreparation, atReset: string | null = null;
    const calls: string[] = [];
    const queue = () => JSON.stringify(manager.getEventQueueSnapshot());
    w.ctx.registerRunPreparation('getter-owner', { prepare(run) { ++generation; first ??= run; } });
    w.kernel.setMode('des');
    w.signalStore.set('guard.g1', 10);
    const p = { readSet: () => ['guard.g1'], dueTime: () => 10, settle: () => false } as EventParticipant;
    Object.defineProperties(p, {
      onSettleOverflow: { enumerable: true, get: () => {
        calls.push('onSettleOverflow');
        w.runner.reset();
        w.runner.scheduleCallback(5, () => {}, { origin: { owner: 'test', kind: 'ui' } });
        atReset = queue();   // the replacement run as the reset (and its own event) left it
        return () => {};
      } },
      holdsRun: { enumerable: true, get: () => {
        calls.push('holdsRun');
        w.runner.scheduleCallback(7, () => {}, { origin: { owner: 'test', kind: 'ui' } });
        return () => false;
      } },
    });
    let outcome: unknown;
    try { outcome = first.events.registerEventParticipant('guard.fixed', 1, p); } catch (error) { outcome = error; }
    expect(calls).toEqual(['onSettleOverflow']);
    expect(generation).toBe(2);
    expect(atReset).not.toBeNull();
    expect(queue()).toEqual(atReset);
    expect(outcome).toBeTypeOf('function');
    (outcome as () => void)();   // the handle of a released run is a no-op
    expect(queue()).toEqual(atReset);
    expect(Reflect.get(w.runner, 'eventOwners').get('guard.fixed')).toBeUndefined();
    expect(Reflect.get(Reflect.get(w.runner, '_runPreparation').run, 'operationDepth')).toBe(0);
    expect(Reflect.get(w.runner, '_actionFailure')).toBe(false);
    expect(getProblems().filter(problem => problem.severity !== 'info')).toEqual([]);
    expect(() => w.runner.fullSnapshot()).not.toThrow();
  });
});

// Review 10 finding 2: `onPostDispatch` resets the run and RETURNS normally. The old loop call must
// check the run epoch before its first write, so the replacement's event counter stays 0 and its
// event stays queued - through every manager entry that drains the queue.
const POST_DISPATCH_ACTION = registerAction('Plan2464.Review10.PostDispatch', () => {});
describe('onPostDispatch that resets the run', () => {
  it.each(['processEvents', 'processAnimated', 'runBatch'] as const)('%s leaves the replacement run untouched', entry => {
    const m = new DESManager();
    m.duration = 1000;
    for (const t of [1, 2, 3]) m.scheduleEventByIndex(t, POST_DISPATCH_ACTION, -1);
    let replacementEvent = -1, atReset: { events: number; time: number; queue: string } | null = null;
    const state = () => ({ events: m.totalEventsProcessed, time: m.currentTime, queue: JSON.stringify(m.getEventQueueSnapshot()) });
    m.onPostDispatch = () => {
      m.onPostDispatch = null;
      m.reset();
      replacementEvent = m.scheduleEventByIndex(1, POST_DISPATCH_ACTION, -1);
      atReset = state();
    };
    const processed = entry === 'processEvents' ? m.processEvents(100)
      : entry === 'processAnimated' ? m.processAnimated(10)
        : m.runBatch(100).eventsProcessed;
    expect(atReset).not.toBeNull();
    expect(atReset!.events).toBe(0);
    expect(state()).toEqual(atReset);
    expect(m.totalEventsProcessed).toBe(0);
    expect(m.getEventQueueSnapshot().map(e => e.id)).toEqual([replacementEvent]);
    expect(processed).toBe(0);
  });
});

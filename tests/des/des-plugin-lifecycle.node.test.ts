// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { PluginContextImpl } from '../../src/core/rv-plugin-context';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import type { SimRunPreparation } from '../../src/core/sim-run-preparation';
import type { MuIdentity, MuSpawn } from '../../src/core/sim-mu-lifecycle';
import { RVSource, registerEngineSourceForNode } from '../../src/core/engine/rv-source';
import { RVMovingUnit } from '../../src/core/engine/rv-mu';
import { registerMaterialFlow } from '../../src/core/material-flow/registry';
import { defineMaterialFlow, type MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { PalletSource } from '../../src/plugins/des/material-flow/PalletSource';
import { clearAllProblems, getProblems } from '../../src/core/hmi/problems-store';
import { beginDesRestore, endDesRestore } from '../../src/core/material-flow/des-restore-guard';
import { runnerFixture } from './runner-fixture';

const kernels: SimulationKernel[] = [], engines: RVSource[] = [], geometries: BoxGeometry[] = [];
afterEach(() => {
  kernels.splice(0).forEach(kernel => kernel.dispose());
  engines.splice(0).forEach(engine => engine.dispose());
  geometries.splice(0).forEach(geometry => geometry.dispose());
  vi.restoreAllMocks(); clearAllProblems();
});

function world(options: { sourceTemplate?: boolean; library?: boolean; headless?: boolean; ambiguous?: boolean; noArrival?: boolean } = {}) {
  const scene = new Scene(); scene.name = 'Lifecycle';
  const add = (name: string, extras: Record<string, unknown> = {}) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = extras;
    node.position.x = scene.children.length * 10; scene.add(node); return node;
  };
  const source = add('Source', { Source: { Interval: 1, LimitNumber: true, MaxNumberMUs: 1 } });
  const station = add('Station', { Station: { ProcessingTime: 0.25 }, ...(options.ambiguous ? { Storage: {} } : {}) });
  const sink = add('Sink', { Sink: {} });
  const template = add('Template', { MUData: { Template: 'part', Fields: { variant: 7 } } });
  const geometry = new BoxGeometry(0.2, 0.2, 0.2); geometries.push(geometry);
  template.add(new Mesh(geometry));
  if (options.sourceTemplate) {
    const engine = new RVSource(source); engines.push(engine);
    engine.computeSpawnConfig({ AutomaticGeneration: true, Interval: 1, LimitNumber: true, MaxNumberMUs: 1 });
    engine.spawnParent = scene; engine.setTemplate(template);
    registerEngineSourceForNode(source, engine);
  }
  if (options.library) {
    registerMaterialFlow(PalletSource as unknown as MaterialFlowDefinition);
    add('PalletSource', { PalletSource: { PalletTemplateRef: 'Template', BlisterTemplateRef: 'Template', PartTemplateRef: 'Template',
      BlisterCount: 1, PartsPerBlister: 1, CarrierCapacity: 1 } });
  }
  let noArrival: Object3D | null = null;
  if (options.noArrival) {
    registerMaterialFlow(defineMaterialFlow({ type: 'TestLifecycleNoArrival', kind: 'station', schema: {},
      continuous: {}, des: { arrivalAt: 'none' } }));
    noArrival = add('NoArrival', { TestLifecycleNoArrival: {} }); station.add(noArrival);
  }
  const f = runnerFixture(scene);
  const part = (node: Object3D) => f.components.find(component => component.node === node)!;
  if (!options.ambiguous) {
    part(source).nextComponents = [part(station)]; part(station).previousComponents = [part(source)];
    part(station).nextComponents = [part(sink)]; part(sink).previousComponents = [part(station)];
  }
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    scene, signalStore: f.signalStore, documentOpenId: 1, features: null as unknown as FeatureLoader,
  });
  const features = viewer.features = new FeatureLoader(viewer as never);
  const ctx = new PluginContextImpl(viewer as never).forPlugin('lifecycle');
  const topology = { root: scene, host: f.host, runHooks: features.runHooks };
  const kernel = new SimulationKernel({ continuousRunner: new ContinuousRunner({ update() {}, reset() {} }, { tick() {} }),
    topology, desRunnerFactory: () => f.runner });
  Object.defineProperty(viewer, 'simulationKernel', { value: kernel }); kernels.push(kernel);
  if (options.headless) f.runner.setSubMode('fastforward');
  return { ...f, scene, source, station, sink, template, noArrival, viewer, features, ctx, kernel, topology };
}

type World = ReturnType<typeof world>;
function observe(w: World, spawned: MuSpawn[] = [], retired: MuIdentity[] = []) {
  let run!: SimRunPreparation;
  const release = w.ctx.registerRunPreparation('lifecycle-owner', { prepare(scope) {
    run = scope;
    scope.events.onMuSpawned!('#owner/Observer', event => { spawned.push(event); });
    scope.events.onMuRetired!('#owner/Observer', event => { retired.push(event); });
  } });
  return { spawned, retired, release, get run() { return run; } };
}

const identity = (event: MuIdentity): MuIdentity => ({ id: event.id, generation: event.generation });

describe('DES plugin lifecycle through the kernel and PluginContext', () => {
  it.each([
    ['source', false], ['source', true], ['explicit', false], ['explicit', true],
    ['robot-library', false], ['robot-library', true], ['none', false], ['none', true],
  ] as const)('%s template path (headless=%s) emits one spawn and retirement per identity', (path, headless) => {
    const w = world({ sourceTemplate: path === 'source', library: path === 'robot-library', headless });
    if (path === 'explicit') w.runner.registerMuVisualFactory('explicit',
      () => new RVMovingUnit(new Object3D(), 'explicit'), undefined, null, w.template);
    const plugin = observe(w);
    w.kernel.setMode('des'); expect(w.kernel.mode).toBe('des');
    if (path === 'explicit') w.runner.createMU('explicit');
    const events = path === 'robot-library' ? plugin.spawned.filter(event => event.templateNode === w.template)
      : path === 'explicit' ? plugin.spawned.slice(1) : plugin.spawned;
    expect(events).toHaveLength(path === 'robot-library' ? 3 : 1);
    expect(new Set(plugin.spawned.map(event => `${event.id}:${event.generation}`)).size).toBe(plugin.spawned.length);
    for (const event of events) {
      expect(event.templateNode).toBe(path === 'none' ? null : w.template);
      expect(event.templateExtras).toBe(path === 'none' ? null : w.template.userData.realvirtual);
      const mu = w.manager.getMU(event.id)!;
      expect(identity(mu)).toEqual(identity(event));
      if (headless) expect(Reflect.get(mu, 'visual')).toBeNull();
    }
    // A pallet retirement recursively retires its blister and part; repeating it is a no-op.
    for (const event of plugin.spawned) {
      const mu = w.manager.getMU(event.id);
      if (mu) { w.manager.retireMU(mu); w.manager.retireMU(mu); }
    }
    expect(plugin.retired.map(identity).sort((a, b) => a.id - b.id))
      .toEqual(plugin.spawned.map(identity).sort((a, b) => a.id - b.id));
  });

  it('reports the real source-to-sink retirement and distinguishes a reused slot', () => {
    const w = world(), plugin = observe(w);
    w.kernel.setMode('des'); w.manager.processUpTo(0.5, 1000);
    expect(plugin.spawned).toHaveLength(1); expect(plugin.retired).toEqual([identity(plugin.spawned[0])]);
    const next = w.runner.createMU();
    expect(next.id).toBe(plugin.spawned[0].id);
    expect(next.generation).toBeGreaterThan(plugin.spawned[0].generation);
    expect(plugin.spawned.map(identity)).toEqual([plugin.retired[0], identity(next)]);
  });

  it('orders each listener kind by owner, independently of registration order', () => {
    const w = world(), log: string[] = [];
    w.ctx.registerRunPreparation('ordered', { prepare({ events }) {
      for (const owner of ['#z/Listener', '#a/Listener', '#m/Listener']) {
        events.onMuSpawned!(owner, () => { log.push(`S:${owner}`); });
        events.onMuRetired!(owner, () => { log.push(`R:${owner}`); });
      }
    } });
    w.kernel.setMode('des'); w.manager.processUpTo(0.5, 1000);
    expect(log).toEqual(['S:#a/Listener', 'S:#m/Listener', 'S:#z/Listener', 'R:#a/Listener', 'R:#m/Listener', 'R:#z/Listener']);
  });

  it.each(['onMuSpawned', 'onMuRetired'] as const)('%s isolates a failure and keeps material flowing', kind => {
    const w = world(), observed = vi.fn();
    w.ctx.registerRunPreparation('errors', { prepare({ events }) {
      events[kind]!('#a/Failing', () => { throw new Error('listener failure'); });
      events[kind]!('#z/Observer', observed);
    } });
    w.kernel.setMode('des'); w.manager.processUpTo(0.5, 1000);
    expect(observed).toHaveBeenCalledOnce();
    expect(w.manager.getMU(0)).toBeNull();
    expect(getProblems().find(problem => problem.code === 'des-plugin-lifecycle-listener')?.detail).toContain('listener failure');
    expect(getProblems().some(problem => problem.code === 'des-action-failed')).toBe(false);
  });

  it('restores silently and resumes delivery afterwards', () => {
    const w = world(), plugin = observe(w);
    w.kernel.setMode('des'); const snapshot = w.runner.fullSnapshot();
    plugin.spawned.length = 0; w.runner.restoreFull(snapshot);
    expect(plugin.spawned).toEqual([]); expect(plugin.retired).toEqual([]);
    const mu = w.runner.createMU(); w.manager.retireMU(mu);
    expect(plugin.spawned.map(identity)).toEqual([identity(mu)]); expect(plugin.retired).toEqual([identity(mu)]);
  });

  it('suppresses even explicit registrations throughout a restore bracket', () => {
    const w = world(), plugin = observe(w); w.kernel.setMode('des'); plugin.spawned.length = 0;
    beginDesRestore();
    try { const mu = w.runner.createMU(); w.manager.retireMU(mu); }
    finally { endDesRestore(); }
    expect(plugin.spawned).toEqual([]); expect(plugin.retired).toEqual([]);
    w.runner.createMU(); expect(plugin.spawned).toHaveLength(1);
  });

  it('resets silently, then delivers the new run first MU to scoped and unscoped listeners', () => {
    const w = world(), plugin = observe(w), retired = vi.fn(), spawned = vi.fn();
    w.runner.simEvents.onMuSpawned!('#direct/Spawn', spawned);
    w.runner.simEvents.onMuRetired!('#direct/Retire', retired);
    w.kernel.setMode('des'); plugin.spawned.length = 0; spawned.mockClear();
    w.kernel.reset();
    expect(retired).not.toHaveBeenCalled(); expect(plugin.retired).toEqual([]);
    expect(spawned).toHaveBeenCalledOnce(); expect(plugin.spawned).toHaveLength(1);
    w.manager.processUpTo(0.5, 1000);
    expect(retired).toHaveBeenCalledOnce(); expect(plugin.retired).toHaveLength(1);
  });

  it('disposes silently, removes subscriptions and metadata, and permits a fresh bind', () => {
    const w = world(), plugin = observe(w), retired = vi.fn();
    w.runner.simEvents.onMuRetired!('#direct/Retire', retired);
    w.kernel.setMode('des'); w.runner.dispose();
    expect(plugin.retired).toEqual([]); expect(retired).not.toHaveBeenCalled();
    plugin.spawned.length = 0;
    w.runner.start([], w.topology);
    expect(plugin.spawned).toHaveLength(1);
    w.manager.processUpTo(0.5, 1000);
    expect(retired).not.toHaveBeenCalled();
  });

  it('makes both unsubscribe handles idempotent and removes all callbacks on owner release', () => {
    const w = world(); let run!: SimRunPreparation;
    const release = w.ctx.registerRunPreparation('handles', { prepare(scope) { run = scope; } });
    w.kernel.setMode('des'); const spawned = vi.fn(), retired = vi.fn();
    const offSpawn = run.events.onMuSpawned!('#handles/Spawn', spawned);
    const offRetire = run.events.onMuRetired!('#handles/Retire', retired);
    const first = w.runner.createMU(); w.manager.retireMU(first);
    expect(spawned).toHaveBeenCalledOnce(); expect(retired).toHaveBeenCalledOnce();
    offSpawn(); offSpawn(); offRetire(); offRetire();
    const second = w.runner.createMU(); w.manager.retireMU(second);
    expect(spawned).toHaveBeenCalledOnce(); expect(retired).toHaveBeenCalledOnce();
    run.events.onMuSpawned!('#handles/Spawn', spawned); run.events.onMuRetired!('#handles/Retire', retired);
    release(); release(); const third = w.runner.createMU(); w.manager.retireMU(third);
    expect(spawned).toHaveBeenCalledOnce(); expect(retired).toHaveBeenCalledOnce();
    expect(() => run.events.onMuSpawned!('#closed/Spawn', spawned)).toThrow(/closed/);
  });

  it.each(['onMuSpawned', 'onMuRetired'] as const)('%s skips the remaining callbacks of an owner removed during delivery', kind => {
    const w = world(), remaining = vi.fn(); let release!: () => void;
    release = w.ctx.registerRunPreparation('self-removal', { prepare({ events }) {
      events[kind]!('#a/Remove', () => { release(); });
      events[kind]!('#z/Remaining', remaining);
    } });
    w.kernel.setMode('des'); w.manager.processUpTo(0.5, 1000);
    expect(remaining).not.toHaveBeenCalled();
  });

  it('D4 observes the first MU at initial entry, reset and both mode changes', () => {
    const w = world(); let first: MuSpawn | null = null, preparations = 0;
    w.ctx.registerRunPreparation('first', { prepare({ events, resetState }) {
      preparations++; resetState(() => { first = null; });
      events.onMuSpawned!('#first/Listener', event => { first ??= event; });
    } });
    w.kernel.setMode('des'); expect(first).toMatchObject({ id: 0 }); expect(preparations).toBe(1);
    w.kernel.reset(); expect(first).toMatchObject({ id: 0 }); expect(preparations).toBe(2);
    const previous = first; w.kernel.setMode('continuous');
    expect(w.ctx.simEvents).toBeNull(); expect(first).toBe(previous);
    w.kernel.setMode('des'); expect(first).toMatchObject({ id: 0 }); expect(first).not.toBe(previous);
    expect(preparations).toBe(3);
  });

  it.each(['cold', 'late', 'disabled', 'removed'] as const)('D11 keeps a %s run snapshot-blocked until reset, without holding progress', async scenario => {
    const w = world();
    if (scenario === 'late') w.kernel.setMode('des');
    w.ctx.registerRunPreparation('incomplete', {
      ...(scenario === 'cold' ? { preload: async () => {} } : {}),
      prepare({ events }) { events.onMuSpawned!('#incomplete/Listener', () => {}); },
    });
    if (scenario !== 'late') w.kernel.setMode('des');
    if (scenario === 'disabled' || scenario === 'removed') {
      expect(() => w.runner.fullSnapshot()).not.toThrow();
      w.viewer.emit('plugins-changed', { id: 'lifecycle', kind: scenario });
    }
    const refused = () => {
      expect(w.runner.incompleteRunOwners).toEqual(['incomplete']);
      expect(() => w.runner.fullSnapshot()).toThrow(/incomplete/i);
      expect(getProblems().find(problem => problem.code === 'des-run-incomplete')?.detail).toContain('incomplete');
    };
    refused(); await w.runner.whenCycleOwnersReady();
    w.manager.processUpTo(0.5, 1000); expect(w.manager.currentTime).toBeGreaterThan(0);
    if (scenario === 'disabled' || scenario === 'removed') w.ctx.registerRunPreparation('incomplete', {
      prepare({ events }) { events.onMuSpawned!('#incomplete/Listener', () => {}); },
    });
    await w.features.preloadAll(); refused();
    w.kernel.reset();
    expect(w.runner.incompleteRunOwners).toEqual([]); expect(() => w.runner.fullSnapshot()).not.toThrow();
    expect(getProblems().some(problem => problem.code === 'des-run-incomplete')).toBe(false);
  });

  it('componentKeyFor returns the own component or nearest ancestor, and null without a match', () => {
    const w = world(), plugin = observe(w); w.kernel.setMode('des');
    const key = w.runner.liveInstances.find(instance => instance.adapter.node === w.station)!.desId;
    const child = new Object3D(), grandchild = new Object3D(); w.station.add(child); child.add(grandchild);
    expect(plugin.run.events.componentKeyFor!(w.station)).toBe(key);
    expect(plugin.run.events.componentKeyFor!(grandchild)).toBe(key);
    expect(plugin.run.events.componentKeyFor!(w.template)).toBeNull();
    expect(plugin.run.events.componentKeyFor!(w.scene)).toBeNull();
  });

  it('componentKeyFor visibly refuses two DES types on the nearest node', () => {
    const w = world({ ambiguous: true }), plugin = observe(w); w.kernel.setMode('des');
    expect(w.runner.liveInstances.filter(instance => instance.adapter.node === w.station)).toHaveLength(2);
    const child = new Object3D(); w.station.add(child);
    expect(plugin.run.events.componentKeyFor!(w.station)).toBeNull();
    expect(plugin.run.events.componentKeyFor!(child)).toBeNull();
    expect(plugin.run.events.arrivalComponentKeyFor!(w.station)).toBeNull();
    expect(plugin.run.events.arrivalComponentKeyFor!(child)).toBeNull();
    expect(getProblems().find(problem => problem.code === 'des-component-key-ambiguous')?.detail).toMatch(/Station.*Storage|Storage.*Station/);
  });

  it('arrivalComponentKeyFor shares component lookup but excludes arrivalAt none without ancestor fallback', () => {
    const w = world({ noArrival: true }), plugin = observe(w); w.kernel.setMode('des');
    const key = w.runner.liveInstances.find(instance => instance.adapter.node === w.station)!.desId;
    const noneKey = w.runner.liveInstances.find(instance => instance.adapter.node === w.noArrival)!.desId;
    const child = new Object3D(), grandchild = new Object3D(), noneChild = new Object3D();
    w.station.add(child); child.add(grandchild); w.noArrival!.add(noneChild);
    for (const events of [w.runner.simEvents, plugin.run.events]) {
      expect(events.arrivalComponentKeyFor!(w.station)).toBe(key);
      expect(events.arrivalComponentKeyFor!(grandchild)).toBe(key);
      expect(events.arrivalComponentKeyFor!(w.noArrival!)).toBeNull();
      expect(events.arrivalComponentKeyFor!(noneChild)).toBeNull();
      expect(events.arrivalComponentKeyFor!(w.template)).toBeNull();
      expect(events.arrivalComponentKeyFor!(w.scene)).toBeNull();
      expect(events.componentKeyFor!(w.noArrival!)).toBe(noneKey);
      expect(events.componentKeyFor!(noneChild)).toBe(noneKey);
    }
    plugin.release(); expect(() => plugin.run.events.arrivalComponentKeyFor!(w.station)).toThrow(/closed/);
  });
});

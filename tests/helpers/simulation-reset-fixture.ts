// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Shared fixtures of the SimulationReset tests (plan-2319 §9.3–9.6).
 *
 *  - {@link resetFixtureGlb}: a Unity-style GLB (path references, no NodeIds) with
 *    a reset request (PLCOutputBool), a done signal (PLCInputBool), a drive and
 *    one or two SimulationReset nodes — loaded by a REAL viewer.
 *  - {@link installTestRuntime}: pre-installs the runtime host with an injected
 *    wall clock and tick, so the feature body finds it and the pulse is stepped
 *    by the test, not by the render loop.
 *  - {@link resetRig}: a narrow viewer around a real SignalStore, re-apply
 *    registry, command registry and runtime — for the interface/replay paths.
 */

import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import type { RVViewer } from '../../src/core/rv-viewer';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore, createSignalWriter, type SignalWriter } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import type { ComponentContext } from '../../src/core/engine/rv-component-registry';
import { RVSimulationReset } from '../../src/core/engine/rv-simulation-reset';
import { EventEmitter } from '../../src/core/rv-events';
import type { SimEventFacade } from '../../src/core/sim-event-facade';
import {
  SIMULATION_RESET_PLUGIN_ID, SimulationResetPlugin, SimulationResetRuntime,
} from '../../src/features/simulation-reset-runtime';

export const REQUEST = 'ResetRequest';
export const DONE = 'ResetDone';

function unityRef(path: string, type: 'PLCOutputBool' | 'PLCInputBool') {
  return { type: 'ComponentReference', path, componentType: `realvirtual.${type}`, componentIndex: 0 };
}

export interface FixtureOptions {
  /** Extras of the first SimulationReset (merged over the wired default). */
  extras?: Record<string, unknown>;
  /** Extras of a second SimulationReset on the same signals; omitted = none. */
  second?: Record<string, unknown>;
  /** Root name (two models need different names to be told apart). */
  root?: string;
  /** Authored start value of the request signal. */
  requestValue?: boolean;
}

/** A Unity-style GLB: Cell/{Body, Signals/{ResetRequest, ResetDone}, Axis(Drive), Reset(SimulationReset)}. */
export async function resetFixtureGlb(options: FixtureOptions = {}): Promise<ArrayBuffer> {
  const scene = new Group();
  scene.name = options.root ?? 'Cell';
  const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
  body.name = 'Body';
  scene.add(body);
  const signals = new Group(); signals.name = 'Signals'; scene.add(signals);
  const request = new Object3D(); request.name = REQUEST; signals.add(request);
  request.userData.realvirtual = { PLCOutputBool: { Name: REQUEST, Status: { Value: options.requestValue === true } } };
  const done = new Object3D(); done.name = DONE; signals.add(done);
  done.userData.realvirtual = { PLCInputBool: { Name: DONE, Status: { Value: false } } };
  const axis = new Group(); axis.name = 'Axis'; scene.add(axis);
  axis.userData.realvirtual = { Drive: { Direction: 'LinearX', TargetSpeed: 100, StartPosition: 0 } };
  const slide = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshStandardMaterial()); slide.name = 'Slide'; axis.add(slide);
  const wired = {
    SignalReset: unityRef(`Signals/${REQUEST}`, 'PLCOutputBool'),
    SignalResetDone: unityRef(`Signals/${DONE}`, 'PLCInputBool'),
  };
  const reset = new Object3D(); reset.name = 'Reset'; scene.add(reset);
  reset.userData.realvirtual = { SimulationReset: { ...wired, ...options.extras } };
  if (options.second) {
    const second = new Object3D(); second.name = 'Reset2'; scene.add(second);
    second.userData.realvirtual = { SimulationReset: { ...wired, ...options.second } };
  }
  return await new GLTFExporter().parseAsync(scene, { binary: true }) as ArrayBuffer;
}

/** The SimulationReset components of the viewer's current model, in path order. */
export function resetComponentsOf(viewer: Pick<RVViewer, 'registry'>): RVSimulationReset[] {
  return viewer.registry!.getAll<RVSimulationReset>('SimulationReset')
    .sort((a, b) => a.path.localeCompare(b.path)).map((e) => e.instance);
}

/**
 * Identity comparison of two component lists. Never `toEqual` on components: a
 * failing deep comparison pretty-prints the whole three.js graph and hangs the page.
 */
export function sameInstances(a: readonly RVSimulationReset[], b: readonly RVSimulationReset[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The runtime the feature installed in this viewer, or null. */
export function runtimeOf(viewer: Pick<RVViewer, 'getPlugin'>): SimulationResetRuntime | null {
  return viewer.getPlugin<SimulationResetPlugin>(SIMULATION_RESET_PLUGIN_ID)?.runtime ?? null;
}

/** Lets the reset microtask (and the async command dispatch) run. */
export function flush(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

export interface TestClock {
  wall: number;
  event: SimEventFacade | null;
  /** Steps every registered POST-tick callback by `dt` simulation seconds. */
  tick(dt: number): void;
  readonly tickCallbacks: number;
}

/** Injected wall clock, event clock and tick for a {@link SimulationResetRuntime}. */
export function testClock(): TestClock & ConstructorParameters<typeof SimulationResetRuntime>[1] {
  const ticks = new Set<(dt: number) => void>();
  const clock = {
    wall: 0,
    event: null as SimEventFacade | null,
    tick(dt: number) { for (const cb of [...ticks]) cb(dt); },
    get tickCallbacks() { return ticks.size; },
    wallNow: () => clock.wall,
    eventClock: () => (clock.event && clock.event.isEventDriven() ? clock.event : null),
    onTick: (cb: (dt: number) => void) => { ticks.add(cb); return () => { ticks.delete(cb); }; },
  };
  return clock;
}

/** Installs the runtime host with a test clock BEFORE the model loads; the feature body reuses it. */
export function installTestRuntime(viewer: RVViewer): { plugin: SimulationResetPlugin; clock: ReturnType<typeof testClock> } {
  const clock = testClock();
  const plugin = new SimulationResetPlugin(clock);
  viewer.use(plugin, 'core');
  return { plugin, clock };
}

/** Counts `simulation-reset-complete` of a viewer. */
export function countResets(viewer: Pick<RVViewer, 'on'>): { readonly count: number; off(): void } {
  let count = 0;
  const off = viewer.on('simulation-reset-complete', () => { count++; });
  return { get count() { return count; }, off };
}

/** An interface-kind writer, as a controller would write the request. */
export function plcWriter(store: SignalStore): SignalWriter {
  return createSignalWriter(store, 'test:plc', 'interface');
}

// ── Narrow-viewer rig ───────────────────────────────────────────────────

export interface ResetRig {
  viewer: RVViewer & { resetCalls: number };
  store: SignalStore;
  registry: NodeRegistry;
  reapply: SignalReapplyRegistry;
  runtime: SimulationResetRuntime;
  clock: ReturnType<typeof testClock>;
  plc: SignalWriter;
  /** Adds an initialised SimulationReset; `wired: false` leaves SignalReset for a direct binding. */
  add(name: string, opts?: { wired?: boolean; minInterval?: number; donePulseTime?: number; done?: boolean }): RVSimulationReset;
  dispose(): void;
}

/**
 * A viewer narrowed to what the runtime and `sim.reset` touch. Its
 * `resetSimulation()` mirrors RVViewer's event order: flag up → reset → resetstat →
 * start → re-apply → flag down → complete; `interface-signals-synced` re-applies as
 * RVViewer does. `beforeRuntime` subscribes listeners BEFORE the runtime exists
 * (a plugin loaded long before the lazy feature, e.g. the PLC plugin's cold reset).
 */
export function resetRig(options: {
  beforeRuntime?: (viewer: RVViewer, plc: SignalWriter) => void;
} = {}): ResetRig {
  const scene = new Scene();
  const registry = new NodeRegistry();
  const store = new SignalStore();
  store.register(REQUEST, `Cell/${REQUEST}`, false, 'PLCOutputBool');
  store.register(DONE, `Cell/${DONE}`, false, 'PLCInputBool');
  const reapply = new SignalReapplyRegistry();
  const emitter = new EventEmitter();
  const viewer = {
    scene, registry, signalStore: store, signalReapply: reapply, loadGeneration: 0,
    signalBindingManager: null, transportManager: null, simulationKernel: null, resetCalls: 0,
    simulationResetInProgress: false, simulationResetSeq: 0,
    on: emitter.on.bind(emitter),
    emit: emitter.emit.bind(emitter),
    getPlugin: () => undefined,
    setSimulationPaused: () => {},
    resetSimulation() {
      viewer.resetCalls++;
      viewer.simulationResetSeq++;
      viewer.simulationResetInProgress = true;
      try {
        emitter.emit('simulation-reset');
        emitter.emit('simulation-resetstat');
        emitter.emit('simulation-start');
        reapply.reapplyAll();
      } finally { viewer.simulationResetInProgress = false; }
      emitter.emit('simulation-reset-complete');
    },
  };
  emitter.on('interface-signals-synced', () => reapply.reapplyAll());
  const plc = plcWriter(store);
  options.beforeRuntime?.(viewer as unknown as RVViewer, plc);
  const clock = testClock();
  const runtime = new SimulationResetRuntime(viewer as unknown as RVViewer, clock);
  const components: RVSimulationReset[] = [];
  const add: ResetRig['add'] = (name, opts = {}) => {
    const c = new RVSimulationReset(new Object3D());
    c.node.name = name;
    c.node.userData.realvirtual = { SimulationReset: {} };
    scene.add(c.node);
    registry.registerNode(`Cell/${name}`, c.node);
    registry.register('SimulationReset', `Cell/${name}`, c);
    c.SignalReset = opts.wired === false ? null : `Cell/${REQUEST}`;
    c.SignalResetDone = opts.done === false ? null : `Cell/${DONE}`;
    c.MinInterval = opts.minInterval ?? 0;
    c.DonePulseTime = opts.donePulseTime ?? 0.2;
    c.init({ registry, signalStore: store, scene, reapply, expectSceneReady: false } as unknown as ComponentContext);
    components.push(c);
    return c;
  };
  return {
    viewer: viewer as unknown as RVViewer & { resetCalls: number },
    store, registry, reapply, runtime, clock, plc, add,
    dispose() {
      for (const c of components.splice(0)) c.dispose();
      runtime.dispose();
    },
  };
}

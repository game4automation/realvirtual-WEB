// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { PluginContextImpl, type PluginContext } from '../src/core/rv-plugin-context';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { SceneFacadeImpl } from '../src/core/facades/scene-facade';
import { CameraFacadeImpl } from '../src/core/facades/camera-facade';
import { ControlsFacadeImpl } from '../src/core/facades/controls-facade';
import { SimLoopFacadeImpl } from '../src/core/facades/sim-loop-facade';
import { GizmoOverlayManager } from '../src/core/engine/rv-gizmo-manager';
import { Scene } from 'three';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { Mesh, Object3D } from 'three';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { DES_RECORD_REFUSAL, installStageRecordCapabilities } from '../src/core/facades/stage-record-facades';
import { muDataPathStation } from './helpers/mu-data-path-station';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';

describe('PluginContextImpl (plan-182 Phase 4a)', () => {
  it('registers pick-only hulls through the existing manager and releases from the same manager', () => {
    const manager = { addAuxRaycastTarget: vi.fn(), removeAuxRaycastTarget: vi.fn() };
    const viewer = { raycastManager: manager };
    const overlay = new PluginContextImpl(viewer as never).forPlugin('hull-test').overlay;
    const hull = new Object3D(), owner = new Object3D();
    const off = overlay.pickHull(hull, owner);
    expect(manager.addAuxRaycastTarget).toHaveBeenCalledWith(hull, owner, { pickOnly: true });
    viewer.raycastManager = { addAuxRaycastTarget: vi.fn(), removeAuxRaycastTarget: vi.fn() };
    off();
    expect(manager.removeAuxRaycastTarget).toHaveBeenCalledWith(hull);
    expect(viewer.raycastManager.removeAuxRaycastTarget).not.toHaveBeenCalled();
  });

  it('creates overlay text through the facade and exposes category subscriptions', () => {
    const scene = new Scene();
    const gizmoManager = new GizmoOverlayManager(scene);
    const viewer = { scene, gizmoManager, markRenderDirty: () => {} };
    const overlay = new PluginContextImpl(viewer as never).forPlugin('text-test').overlay;
    let notifications = 0;
    const off = overlay.subscribe(() => { notifications++; });
    setOverlayVisible('motionTargets', false);
    expect(overlay.visible('motionTargets')).toBe(false);
    setOverlayVisible('motionTargets', true);
    expect(notifications).toBeGreaterThan(0);
    const label = overlay.text(new Object3D(), 'pick PTP');
    expect(label.root.parent).toBe(overlay.scene);
    expect(label.root.layers.mask).toBe(1 << 3);
    label.dispose(); overlay.release(); off();
    expect(scene.children).toHaveLength(0);
    setOverlayVisible('motionTargets', false);
    gizmoManager.destroy();
  });

  it('owns and releases UI slots per plugin, without stale disposers removing a replacement', () => {
    const uiRegistry = new UIPluginRegistry();
    const viewer = { uiRegistry };
    const context = new PluginContextImpl(viewer as never).forPlugin('test-ui');
    const other = new PluginContextImpl(viewer as never).forPlugin('other-ui');
    const old = context.registerUISlots([{ slot: 'overlay', component: () => null }]);
    const replacement = context.registerUISlots([{ slot: 'overlay', component: () => null }]);
    const releaseOther = other.registerUISlots([{ slot: 'overlay', component: () => null }]);
    old(); expect(uiRegistry.getSlotComponents('overlay')).toHaveLength(2);
    replacement(); expect(uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
    replacement(); expect(uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
    releaseOther(); expect(uiRegistry.getSlotComponents('overlay')).toEqual([]);
  });

  function makeMockViewer(): never {
    return {
      signalStore: new SignalStore(),
      registry: { getNode: () => null, getPathForNode: () => null, forEachNode: () => {} },
      transportManager: null,
      connectionState: 'Disconnected' as const,
      camera: null,
      controls: null,
      renderer: null,
      drives: [],
      isSimulationPaused: false,
      emit: () => {},
      on: () => () => {},
      setSimulationPaused: () => {},
      clearPauseReasons: () => {},
      animateCameraTo: () => {},
      fitToNodes: () => {},
      focusByPath: () => {},
      clearFocus: () => {},
      highlightByPath: () => {},
      clearHighlight: () => {},
      loadModel: () => Promise.resolve({}),
      clearModel: () => {},
    } as never;
  }

  it('exposes scene, camera, controls, simLoop as sub-facades', () => {
    const ctx = new PluginContextImpl(makeMockViewer());
    expect(ctx.scene).toBeInstanceOf(SceneFacadeImpl);
    expect(ctx.camera).toBeInstanceOf(CameraFacadeImpl);
    expect(ctx.controls).toBeInstanceOf(ControlsFacadeImpl);
    expect(ctx.simLoop).toBeInstanceOf(SimLoopFacadeImpl);
  });

  it('shares the viewer sim loop, also for per-plugin contexts (ticks must reach fixedUpdate)', () => {
    const viewer = makeMockViewer() as unknown as { _simLoop: SimLoopFacadeImpl };
    viewer._simLoop = new SimLoopFacadeImpl(viewer as never);
    const ctx = new PluginContextImpl(viewer as never);
    expect(ctx.simLoop).toBe(viewer._simLoop);
    expect(ctx.forPlugin('plc').simLoop).toBe(viewer._simLoop);
  });

  it('exposes the live viewer simulation clock read-only, also for per-plugin contexts', () => {
    const viewer = { simTime: 12.75 };
    const context = new PluginContextImpl(viewer as never);
    const plugin: PluginContext = context.forPlugin('mu-data-runtime');
    const descriptor = Object.getOwnPropertyDescriptor(PluginContextImpl.prototype, 'simulationTime');
    expect(descriptor?.get).toBeTypeOf('function');
    expect(descriptor?.set).toBeUndefined();
    expect(context.simulationTime).toBe(12.75);
    expect(plugin.simulationTime).toBe(12.75);
    viewer.simTime = 28.5;
    expect(context.simulationTime).toBe(28.5);
    expect(plugin.simulationTime).toBe(28.5);
    viewer.simTime = 0;
    expect(context.simulationTime).toBe(0);
    expect(plugin.simulationTime).toBe(0);
  });

  it('transport is null when transportManager is null', () => {
    const ctx = new PluginContextImpl(makeMockViewer());
    expect(ctx.transport).toBeNull();
  });

  it('transport is lazy-cached and re-created when manager pointer changes', () => {
    const mgr1 = { surfaces: [] };
    const mgr2 = { surfaces: [] };
    const viewer = makeMockViewer() as unknown as { transportManager: object | null };
    viewer.transportManager = mgr1;
    const ctx = new PluginContextImpl(viewer as never);
    const t1 = ctx.transport;
    const t2 = ctx.transport;
    expect(t1).toBe(t2);  // same instance on second call

    viewer.transportManager = mgr2;  // new pointer
    const t3 = ctx.transport;
    expect(t3).not.toBe(t1);
  });

  it('signals/nodes are live getters (reflect changes)', () => {
    const viewer = makeMockViewer() as unknown as { signalStore: unknown };
    const ctx = new PluginContextImpl(viewer as never);
    expect(ctx.signals).not.toBeNull();
    viewer.signalStore = null;
    expect(ctx.signals).toBeNull();
  });

  it('exposes a stable read-only binding view and follows manager replacement', () => {
    const h = muDataPathStation();
    try {
      const ctx: PluginContext = h.pluginContext;
      const view = ctx.signalBindings!;
      const rows = () => {
        const result: unknown[][] = [];
        view.forEachTextBinding((instance, field, source, target, role) => result.push([instance, field, source, target, role]));
        return result;
      };
      expect(rows()).toEqual([]);
      expect(Object.keys(view).sort()).toEqual(['forEachTextBinding', 'version']);
      expect(Object.isFrozen(view)).toBe(true);
      expect(ctx.signalBindings).toBe(view);
      const initial = view.version;
      const name = h.bindText(h.reader, 3);
      expect(view.version).toBeGreaterThan(initial);
      expect(rows()).toEqual([[h.reader, 'DataText', name, undefined, 'feedback']]);
      const bound = view.version;
      h.bindings.unbindAll('station');
      expect(view.version).toBeGreaterThan(bound); expect(rows()).toEqual([]);
      h.bindText(h.reader, 5);
      const rebound = view.version;
      h.bindings.applyMappings('station', h.reader.node, [{ kind: 'direct-feedback', componentPath: '.',
        slot: 'DataText', sourceKind: 'internal', signal: name, direction: 'plcInput', enabled: false }]);
      expect(view.version).toBeGreaterThan(rebound); expect(rows()).toEqual([]);
      const viewer = makeMockViewer() as unknown as { signalBindingManager: typeof h.bindings | null };
      viewer.signalBindingManager = h.bindings;
      const fresh = new PluginContextImpl(viewer as never).forPlugin('limit-reader');
      h.bindText(h.reader, 7);
      const previous = fresh.signalBindings;
      viewer.signalBindingManager = null;
      expect(fresh.signalBindings).toBeNull();
      viewer.signalBindingManager = h.bindings;
      expect(fresh.signalBindings).toBe(previous);
    } finally { h.dispose(); }
  });

  it('stores no manager or binding view in a context, even before the next getter after model clear', () => {
    const h = muDataPathStation();
    const replacement = new SignalBindingManager(h.signalStore, h.registry);
    try {
      const viewer = makeMockViewer() as unknown as { signalBindingManager: SignalBindingManager | null };
      viewer.signalBindingManager = h.bindings;
      const context = new PluginContextImpl(viewer as never);
      const plugin = context.forPlugin('limit-reader');
      const before = [context, plugin].map(ctx => Object.getOwnPropertyDescriptors(ctx));
      const unchanged = () => [context, plugin].forEach((ctx, index) => {
        const descriptors = Object.getOwnPropertyDescriptors(ctx);
        expect(Reflect.ownKeys(descriptors)).toEqual(Reflect.ownKeys(before[index]));
        for (const key of Object.keys(descriptors)) {
          const value = descriptors[key].value;
          expect(value, `context field ${key}`).toBe(before[index][key].value);
          if (value === viewer) continue; // The live viewer pointer is the only permitted owner.
          for (const forbidden of [h.bindings, h.bindings.reader, replacement, replacement.reader]) {
            expect(value, `context field ${key}`).not.toBe(forbidden);
            if (value && typeof value === 'object') expect(Object.values(value)).not.toContain(forbidden);
          }
        }
      });
      expect(context.signalBindings).toBe(h.bindings.reader);
      expect(plugin.signalBindings).toBe(h.bindings.reader);
      unchanged();
      viewer.signalBindingManager = null;
      h.bindings.dispose();
      unchanged(); // No binding getter has run since model clear.
      expect(context.signalBindings).toBeNull(); expect(plugin.signalBindings).toBeNull();
      viewer.signalBindingManager = replacement;
      unchanged(); // No binding getter has run since manager replacement.
      expect(context.signalBindings).toBe(replacement.reader);
      expect(plugin.signalBindings).toBe(replacement.reader);
      expect(replacement.reader).not.toBe(h.bindings.reader);
      unchanged();
    } finally { replacement.dispose(); h.dispose(); }
  });

  it('signals facade passes getAll through to the store (plan-2235 discovery by name)', () => {
    const all = new Map<string, boolean | number>([['Vendor.M1.Level', 2]]);
    const viewer = makeMockViewer() as unknown as { signalStore: SignalStore };
    Object.assign(viewer.signalStore, { getAll: () => new Map(all) });
    const ctx = new PluginContextImpl(viewer as never);
    const got = ctx.signals!.getAll();
    expect([...got]).toEqual([['Vendor.M1.Level', 2]]);
    got.set('Foreign', 1);
    expect(ctx.signals!.getAll().has('Foreign')).toBe(false);
  });

  it('signals facade passes exactNameForPath through (exact lookup only, plan-2235)', () => {
    const viewer = makeMockViewer() as unknown as { signalStore: SignalStore };
    const exact = new Map([['Line/M1/Vendor.M1.Level', 'Vendor.M1.Level']]);
    Object.assign(viewer.signalStore, { exactNameForPath: (p: string) => exact.get(p) });
    const ctx = new PluginContextImpl(viewer as never);
    expect(ctx.signals!.exactNameForPath('Line/M1/Vendor.M1.Level')).toBe('Vendor.M1.Level');
    expect(ctx.signals!.exactNameForPath('M1/Vendor.M1.Level')).toBeUndefined();
  });

  it('events returns the viewer (no cast, since RVViewer extends EventEmitter)', () => {
    const viewer = makeMockViewer();
    const ctx = new PluginContextImpl(viewer);
    expect(ctx.events).toBe(viewer);
  });

  it('exposes live engine mode and current DES run identity without private runner imports', () => {
    const viewer = makeMockViewer() as unknown as { simulationKernel: unknown };
    viewer.simulationKernel = null;
    const ctx = new PluginContextImpl(viewer as never);
    expect(ctx.simulationMode).toBe('continuous');
    expect(ctx.activeSimulationRunId).toBeNull();
    let active: string | null = JSON.stringify({ runId: 'run-a', seed: 1 });
    const kernel = { mode: 'des', desControl: () => ({ activeRunInfoJson: () => active }) };
    viewer.simulationKernel = kernel;
    expect(ctx.simulationMode).toBe('des');
    expect(ctx.activeSimulationRunId).toBe('run-a');
    active = null;
    expect(ctx.activeSimulationRunId).toBeNull();
    kernel.mode = 'continuous';
    expect(ctx.simulationMode).toBe('continuous');
  });

  // -- plan-2229 Phase 3: recording capabilities (plugins rule 1) --

  describe('plan-2229 stage / simTime / simCapture / loadGeneration', () => {
    let unregister: () => void = () => {};
    beforeEach(() => { unregister = installStageRecordCapabilities(); });
    afterEach(() => unregister());

    function modelViewer() {
      const root = new Object3D(); root.name = 'Model';
      const preNode = new Mesh(); preNode.name = 'Pre'; root.add(preNode);
      const spawnNode = new Mesh(); spawnNode.name = 'Spawned'; root.add(spawnNode);
      const tm = new RVTransportManager();
      const pre = new RVMovingUnit(preNode, 'doc'); pre.preplaced = true;
      tm.registerPreplaced(pre, root);
      const spawned = new RVMovingUnit(spawnNode, 'Source1');
      tm.mus.push(pre, spawned); // an activated pre-placed MU is in both lists
      const viewer = makeMockViewer() as unknown as Record<string, unknown>;
      Object.assign(viewer, {
        transportManager: tm, currentModelRoot: root, loadGeneration: 7, simTime: 1.5, simulationKernel: null,
        whenSceneReady: () => Promise.resolve(),
      });
      return { viewer, root, tm, pre, spawned };
    }

    it('not installed = undefined (USD recorder not loaded); contexts made BEFORE and AFTER the install see them', () => {
      unregister();
      const { viewer } = modelViewer();
      const before: PluginContext = new PluginContextImpl(viewer as never);
      expect(before.stage).toBeUndefined();
      expect(before.simTime).toBeUndefined();
      expect(before.simCapture).toBeUndefined();
      expect(before.loadGeneration).toBeUndefined();
      expect(typeof before.whenSceneReady).toBe('function');
      unregister = installStageRecordCapabilities();
      const after: PluginContext = new PluginContextImpl(viewer as never).forPlugin('usd-anim-recorder');
      for (const ctx of [before, after]) {
        expect(ctx.stage).not.toBeNull();
        expect(ctx.simTime!.poseTime).toBe(1.5);
        expect(typeof ctx.simCapture!.preflight).toBe('function');
      }
      expect(before.simTime).toBe(before.simTime); // cached per context
      unregister();
      expect(before.simTime).toBeUndefined();
      expect(after.stage).toBeUndefined();
      expect(typeof before.whenSceneReady).toBe('function');
    });

    it('ownership: overlapping installs, stale and repeated cleanups never strip a live owner', () => {
      unregister(); // the beforeEach owner leaves; nothing installed now
      const { viewer } = modelViewer();
      const ctx: PluginContext = new PluginContextImpl(viewer as never);
      const a = installStageRecordCapabilities();
      const facade = ctx.simTime;
      const b = installStageRecordCapabilities();
      a(); // install A, install B, uninstall A: B still owns them
      expect(ctx.simTime).toBe(facade); // a live context keeps working, same cached facade
      expect(ctx.loadGeneration).toBe(7);
      a(); a(); // repeated stale cleanup: no effect
      expect(ctx.simCapture).toBeDefined();
      b();
      expect(ctx.simTime).toBeUndefined(); // the last owner removes them
      b();
      const c = installStageRecordCapabilities(); // reinstall after cleanup
      expect(ctx.simTime!.poseTime).toBe(1.5);
      // a stale cleanup never deletes descriptors installed by someone else
      c();
      const foreign = { configurable: true, get: () => 'foreign' };
      Object.defineProperty(PluginContextImpl.prototype, 'simTime', foreign);
      const d = installStageRecordCapabilities();
      Object.defineProperty(PluginContextImpl.prototype, 'simTime', foreign); // overwritten later by another party
      d();
      expect((ctx as unknown as { simTime: unknown }).simTime).toBe('foreign');
      delete (PluginContextImpl.prototype as unknown as Record<string, unknown>).simTime;
      unregister = installStageRecordCapabilities();
    });

    it('stage is null without a model and collects every MU once, pre-placed first', () => {
      const empty: PluginContext = new PluginContextImpl(makeMockViewer());
      expect(empty.stage).toBeNull();
      const { viewer, root, pre, spawned } = modelViewer();
      const ctx: PluginContext = new PluginContextImpl(viewer as never);
      const snap = ctx.stage!.collect()!;
      expect(snap.generation).toBe(7);
      expect(snap.input.root).toBe(root);
      expect(snap.mus.map((m) => [m.muId, m.preplaced, m.node?.name])).toEqual([
        [pre.id, true, 'Pre'], [spawned.id, false, 'Spawned'],
      ]);
      // Timeline form: every MU node is left out of the hierarchy, the pre-placed one is listed.
      expect(snap.input.exclude.has(pre.node)).toBe(true);
      expect(snap.input.exclude.has(spawned.node)).toBe(true);
      expect(snap.input.preplaced.map((p) => p.muId)).toEqual([pre.id]);
      const seen: number[] = [];
      ctx.stage!.forEachMu((mu) => seen.push(mu.id));
      expect(seen).toEqual([pre.id, spawned.id]);
      expect(ctx.stage!.muEntry(spawned)).toEqual({ muId: spawned.id, node: spawned.node, template: null, preplaced: false });
    });

    it('simTime: continuous = viewer.simTime; DES = render clock + refusal; no kernel = none', () => {
      const { viewer } = modelViewer();
      const ctx: PluginContext = new PluginContextImpl(viewer as never);
      expect(ctx.simTime!.kernel).toBe('none');
      viewer.simulationKernel = { desControl: () => null };
      expect(ctx.simTime!.kernel).toBe('continuous');
      expect(ctx.simTime!.poseTime).toBe(1.5);
      expect(ctx.simTime!.recordRefusal).toBeNull();
      expect(typeof ctx.simTime!.speed).toBe('number');
      viewer.simulationKernel = { desControl: () => ({ simTime: 0, renderClock: 0.1 }) };
      expect(ctx.simTime!.kernel).toBe('des');
      expect(ctx.simTime!.poseTime).toBe(0.1);
      expect(ctx.simTime!.recordRefusal).toBe(DES_RECORD_REFUSAL);
    });

    it('simCapture: preflight refusal, step = captureStep(n, 1/60), end exactly once', () => {
      const { viewer } = modelViewer();
      const calls: string[] = [];
      let refuse: string | null = 'Video capture supports the continuous simulation only (DES mode is active).';
      Object.assign(viewer, {
        capturePreflight: () => refuse,
        beginCapture: (o: { width: number; height: number; frameDt: number }) => calls.push(`begin ${o.width}x${o.height} ${o.frameDt.toFixed(4)}`),
        captureStep: (n: number, dt: number) => calls.push(`step ${n} ${dt.toFixed(4)}`),
        endCapture: () => calls.push('end'),
        captureAbortReason: null,
        renderer: { getSize: (v: { set(x: number, y: number): unknown }) => v.set(640, 480) },
      });
      const ctx: PluginContext = new PluginContextImpl(viewer as never);
      expect(ctx.simCapture!.preflight()).toBe(refuse);
      expect(ctx.simCapture!.begin()).toEqual({ refusal: refuse });
      expect(calls).toEqual([]); // the preflight is pure
      refuse = null;
      const begun = ctx.simCapture!.begin();
      if (!('session' in begun)) throw new Error('expected a session');
      begun.session.step(1);
      begun.session.end();
      begun.session.end();
      expect(calls).toEqual(['begin 640x480 0.0167', 'step 1 0.0167', 'end']);
      expect(() => begun.session.step(1)).toThrow();
    });

    it('loadGeneration, whenSceneReady and nodes.getAddressForNode come from the viewer', () => {
      const { viewer } = modelViewer();
      const ready = Promise.resolve();
      viewer.whenSceneReady = () => ready;
      viewer.registry = { getNode: () => null, getPathForNode: () => null, forEachNode: () => {}, getAddressForNode: () => '#id' };
      const ctx: PluginContext = new PluginContextImpl(viewer as never);
      expect(ctx.loadGeneration).toBe(7);
      viewer.loadGeneration = 8;
      expect(ctx.loadGeneration).toBe(8);
      expect(ctx.whenSceneReady!()).toBe(ready);
      expect(ctx.nodes!.getAddressForNode(new Object3D())).toBe('#id');
    });
  });
});

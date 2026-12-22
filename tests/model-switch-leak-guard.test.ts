// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, LineSegments, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { createTestViewer } from './helpers/create-test-viewer';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PluginContextImpl } from '../src/core/rv-plugin-context';
import { AABB } from '../src/core/engine/rv-aabb';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVDriveCylinder } from '../src/core/engine/rv-drive-cylinder';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { RVWebOperatorPanel } from '../src/core/engine/rv-web-operator-panel';
import { RVLoadStack, subscribeLoadStackTemplates } from '../src/core/engine/rv-load-stack';
import { RVLamp } from '../src/core/engine/rv-lamp';
import { RVSceneButtonMoveable } from '../src/core/engine/rv-scene-button-moveable';
import { loadAuthoringModel } from '../src/core/editor/rv-authoring-load';
import { bootNestedViewer, documentBytes, findByName, INNER_URL, OUTER_URL } from './helpers/nested-placement-fixture';
import { RVSource } from '../src/core/engine/rv-source';
import { RVFreeBody, RVMovable } from '../src/core/engine/rv-free-body';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { liveControlRenameListenerCount } from '../src/core/engine/rv-slot-authority';

/** Inspect the real viewer bus without adding a production listener-count API. */
function listenerCount(viewer: RVViewer, event: string): number {
  const { listeners } = viewer as unknown as { listeners: Map<string, Set<unknown>> };
  return listeners.get(event)?.size ?? 0;
}

function expectReleasedSignalCache(context: PluginContextImpl): void {
  // Inspect BEFORE reading signals: that getter already cleared a missing
  // store before this fix, masking an idle context's retained facade/store.
  for (const field of ['_signalFacadeCache', '_signalFacadeCacheKey', '_signalFacadeCacheUnsub']) {
    expect(Object.getOwnPropertyDescriptor(context, field)?.value, field).toBeNull();
  }
}

/** Minimal real components, as in drive-follow-position-endpositions.test.ts.
 * Empty GLBs keep the load deterministic; the real loadModel/clearModel path
 * owns all teardown, including on the next load's implicit clear. */
function attachComponents(viewer: RVViewer) {
  const registry = viewer.registry!;
  const store = viewer.signalStore!;
  const tm = viewer.transportManager!;
  const root = viewer.currentModelRoot!;
  const context: ComponentContext = {
    registry, signalStore: store, transportManager: tm, root,
    scene: viewer.scene, events: viewer, reapply: viewer.signalReapply,
  };
  const sensors: RVSensor[] = [];
  const followers: RVDriveFollowPosition[] = [];
  const bodies: RVFreeBody[] = [];
  const movables: RVMovable[] = [];
  for (let i = 0; i < 2; i++) {
    const node = new Object3D();
    node.name = `Axis${i}`;
    root.add(node);
    const path = NodeRegistry.computeNodePath(node);
    registry.registerNode(path, node);
    const positionPath = `${path}/Position`;
    store.register(`Position${i}`, positionPath, 0, 'PLCOutputFloat');
    store.buildIndex();
    const drive = new RVDrive(node);
    drive.Direction = DriveDirection.LinearX;
    drive.initDrive();
    registry.register('Drive', path, drive);
    viewer.drives.push(drive);
    const cylinder = new RVDriveCylinder(node);
    cylinder.init(context);
    registry.register('Drive_Cylinder', path, cylinder);
    const surface = new RVTransportSurface(node, new AABB());
    surface.init(context);
    registry.register('TransportSurface', path, surface);
    const follow = new RVDriveFollowPosition(node);
    follow.Position = positionPath;
    follow.init(context);
    registry.register('Drive_FollowPosition', path, follow);
    followers.push(follow);

    const sensor = new RVSensor(node, new AABB());
    sensor.AutoRay = false;
    sensor.UseRaycast = true;
    sensor.RayCastLength = 500;
    sensor.init(context);
    registry.register('Sensor', path, sensor);
    sensors.push(sensor);

    const body = new RVFreeBody(node);
    body.init(context);
    registry.register('FreeBody', path, body);
    bodies.push(body);
    const movable = new RVMovable(node);
    movable.init(context);
    registry.register('Movable', path, movable);
    movables.push(movable);
  }
  // A self-template source exercises the real ghost/edge overlay teardown as
  // well as both viewer-bus subscriptions installed by RVSource.init().
  const sourceNode = new Mesh(new BoxGeometry(0.6, 0.4, 0.6), new MeshStandardMaterial());
  sourceNode.name = 'LeakGuardSource';
  root.add(sourceNode);
  const sourcePath = NodeRegistry.computeNodePath(sourceNode);
  registry.registerNode(sourcePath, sourceNode);
  const source = new RVSource(sourceNode);
  source.sourceIsTemplate = true;
  source.init(context);
  registry.register('Source', sourcePath, source);
  const sourceDispose = vi.spyOn(source, 'dispose');
  const disposals = [...viewer.drives, ...sensors, ...followers, ...bodies, ...movables,
    ...registry.getAll<RVDriveCylinder>('Drive_Cylinder').map(x => x.instance),
    ...registry.getAll<RVTransportSurface>('TransportSurface').map(x => x.instance)].map(x => vi.spyOn(x, 'dispose'));
  return { registry, store, tm, sensors, followers, bodies, movables, source, sourceDispose, disposals };
}

describe('model-switch memory leak guard', () => {
  it('releases subscriptions, static populations and idle context caches across five A -> B cycles', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const { viewer } = handle;
    const contexts = [viewer._pluginContext, viewer._pluginContext.forPlugin('leak-guard')];
    let previous: ReturnType<typeof attachComponents> | undefined;
    try {
      viewer.clearModel(); // also covers the no-model / null-registry path
      const unloadedSelectionBaseline = listenerCount(viewer, 'selection-changed');
      // Include connection mode's one model-scoped rename subscription and
      // any viewer listeners installed by the first load, before test components.
      await viewer.loadModel('baseline.glb', { data: shareGlbBytes(), selfContained: true });
      const renameBaseline = liveControlRenameListenerCount();
      const layoutBaseline = listenerCount(viewer, 'layout-transform-update');
      const modeBaseline = listenerCount(viewer, 'mode-changed');
      const simulationBaseline = listenerCount(viewer, 'simulation-start');
      const selectionBaseline = listenerCount(viewer, 'selection-changed');
      let clearedBaseline = 0;
      const expectReleasedComponents = (checkCounts = true) => {
        expect(listenerCount(viewer, 'simulation-start')).toBe(simulationBaseline);
        // The model-scoped dispatcher subscribes only while a model is loaded.
        expect(listenerCount(viewer, 'selection-changed')).toBe(
          viewer.currentModelRoot ? selectionBaseline : unloadedSelectionBaseline,
        );
        expect(listenerCount(viewer, 'layout-transform-update')).toBe(layoutBaseline);
        expect(listenerCount(viewer, 'mode-changed')).toBe(modeBaseline);
        // Allow one late bounded listener from library-component-diagnose.body.ts:47 under load.
        expect(listenerCount(viewer, 'model-cleared')).toBeLessThanOrEqual(clearedBaseline + 1);
        expect(RVFreeBody.bodies).toHaveLength(0);
        expect(RVMovable.movables).toHaveLength(0);
        for (const context of contexts) expectReleasedSignalCache(context);
        if (previous) {
          expect(previous.tm.sensors).toHaveLength(0);
          // reset(true) retains the source list; its entries must be disposed.
          expect(previous.sourceDispose).toHaveBeenCalledOnce();
          if (checkCounts) for (const dispose of previous.disposals) expect(dispose).toHaveBeenCalledOnce();
          expect(Object.getOwnPropertyDescriptor(previous.source, '_replicaCtx')?.value).toBeNull();
        }
      };
      for (let cycle = 0; cycle < 5; cycle++) {
        for (const model of ['A', 'B']) {
          await viewer.loadModel(`${model}.glb`, {
            data: shareGlbBytes({ scenes: [{ nodes: [0] }], nodes: [{ name: model }] }),
            selfContained: true,
          });
          // library-component-diagnose.body.ts:47 installs a bounded listener asynchronously on scene-ready.
          if (cycle === 0) clearedBaseline = Math.max(clearedBaseline, listenerCount(viewer, 'model-cleared'));
          // Every load implicitly clears the preceding populated model. No
          // signals getter or manual component disposal has run since then.
          expect(liveControlRenameListenerCount()).toBe(renameBaseline);
          expectReleasedComponents();
          const current = attachComponents(viewer);
          expect(current.store).not.toBe(previous?.store);
          expect(current.tm).not.toBe(previous?.tm);
          expect(liveControlRenameListenerCount()).toBe(renameBaseline + 2);
          expect(listenerCount(viewer, 'layout-transform-update')).toBe(layoutBaseline + 3);
          expect(listenerCount(viewer, 'mode-changed')).toBe(modeBaseline + 1);
          expect(RVFreeBody.bodies).toEqual(current.bodies);
          expect(RVMovable.movables).toEqual(current.movables);
          expect(current.tm.sensors).toEqual(current.sensors);
          expect(current.tm.sources).toEqual([current.source]);
          expect(current.sourceDispose).not.toHaveBeenCalled();
          for (const context of contexts) {
            const facade = context.signals;
            expect(facade).not.toBeNull();
            expect(context.signals).toBe(facade); // preserve per-store facade identity
            expect(Object.getOwnPropertyDescriptor(context, '_signalFacadeCacheKey')?.value).toBe(current.store);
          }
          previous = current;
        }
      }
      viewer.clearModel();
      const clearedRenameCount = liveControlRenameListenerCount();
      // With no model, connection mode may release its own subscription too.
      expect(clearedRenameCount).toBeLessThanOrEqual(renameBaseline);
      expectReleasedComponents();
      expect(viewer.signalStore).toBeNull();
      expect(viewer.transportManager).toBeNull();
      expect(viewer.registry).toBeNull();
      // Subtree cleanup may already have disposed a component before the
      // model sweep, and failed/empty loads may clear the model twice.
      for (const component of [...previous!.sensors, ...previous!.followers, ...previous!.bodies, ...previous!.movables]) {
        expect(() => component.dispose()).not.toThrow();
      }
      viewer.clearModel();
      expect(liveControlRenameListenerCount()).toBe(clearedRenameCount);
      expectReleasedComponents(false);
      for (const context of contexts) expect(context.signals).toBeNull();
      // A per-switch leak would add >= 9 listeners over the 10 loads.
      expect(listenerCount(viewer, 'model-cleared')).toBeLessThanOrEqual(clearedBaseline + 1);
    } finally { handle.dispose(); }
  }, 60_000);

  it('disposes sources before geometry and continues past failed component disposal', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const { viewer } = handle;
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await viewer.loadModel('dispose-order.glb', { data: shareGlbBytes(), selfContained: true });
      const registry = viewer.registry!;
      const failure = new Error('dispose failed');
      // Insert failing entries first to prove both loops continue to the real
      // instances, and that one failed type does not prevent the next type.
      const failures = [];
      for (const type of ['Sensor', 'Drive_FollowPosition']) {
        const node = new Object3D();
        node.name = `Failing${type}`;
        viewer.currentModelRoot!.add(node);
        const path = NodeRegistry.computeNodePath(node);
        registry.registerNode(path, node);
        const dispose = vi.fn(() => { throw failure; });
        registry.register(type, path, { dispose });
        failures.push({ path, dispose });
      }
      const renameBaseline = liveControlRenameListenerCount();
      const layoutBaseline = listenerCount(viewer, 'layout-transform-update');
      const modeBaseline = listenerCount(viewer, 'mode-changed');
      const current = attachComponents(viewer);
      expect(liveControlRenameListenerCount()).toBe(renameBaseline + 2);
      expect(listenerCount(viewer, 'layout-transform-update')).toBe(layoutBaseline + 3);
      expect(listenerCount(viewer, 'mode-changed')).toBe(modeBaseline + 1);
      let resetFinished = false;
      const reset = current.tm.reset.bind(current.tm);
      vi.spyOn(current.tm, 'reset').mockImplementation((disposeSources, seen) => {
        reset(disposeSources, seen);
        resetFinished = true;
      });
      const sourceEdges = current.source.node.children.filter((child): child is LineSegments => child instanceof LineSegments);
      expect(sourceEdges).toHaveLength(1);
      const edgeDisposals = sourceEdges.map(edge => vi.spyOn(edge.geometry, 'dispose'));
      const sourceDisposalState: boolean[][] = [];
      const disposeSource = RVSource.prototype.dispose.bind(current.source);
      current.sourceDispose.mockImplementation(() => {
        sourceDisposalState.push([
          viewer.transportManager === current.tm, viewer.registry === registry, current.source.node.parent !== null,
          current.source.node.children.some(child => child.userData._isGhostOverlay),
        ]);
        disposeSource();
      });
      const disposalState: boolean[][] = [];
      const disposals = current.sensors.map(sensor => {
        // attachComponents already installed an instance spy; bind the real
        // implementation rather than recursively calling that same spy.
        const dispose = RVSensor.prototype.dispose.bind(sensor);
        return vi.spyOn(sensor, 'dispose').mockImplementation(() => {
          // Record here and assert outside clearModel's try/catch, which
          // deliberately catches a throwing dispose (including assertions).
          disposalState.push([
            resetFinished, viewer.registry === registry, sensor.node.parent !== null,
            sensor.node.children.some(child => child.name.endsWith('_sensorRay')),
          ]);
          dispose();
        });
      });

      viewer.clearModel();

      expect(current.tm.reset).toHaveBeenCalledWith(true, expect.any(Set));
      expect(current.sourceDispose).toHaveBeenCalledOnce();
      expect(sourceDisposalState).toEqual([[true, true, true, true]]);
      expect(current.source.node.children.some(child => child.userData._isGhostOverlay)).toBe(false);
      for (const dispose of edgeDisposals) expect(dispose).toHaveBeenCalledOnce();
      for (const dispose of disposals) expect(dispose).toHaveBeenCalledOnce();
      expect(disposalState).toEqual([[false, true, true, true], [false, true, true, true]]);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('component dispose failed at'), failure);
      expect(warning.mock.calls.filter(call => call[1] === failure)).toHaveLength(2);
      for (const { path, dispose } of failures) {
        expect(dispose).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledWith(`[loader] component dispose failed at "${path}":`, failure);
      }
      expect(current.tm.sensors).toHaveLength(0);
      expect(liveControlRenameListenerCount()).toBeLessThanOrEqual(renameBaseline);
      expect(listenerCount(viewer, 'layout-transform-update')).toBe(layoutBaseline);
      expect(listenerCount(viewer, 'mode-changed')).toBe(modeBaseline);
      expect(RVFreeBody.bodies).toHaveLength(0);
      expect(RVMovable.movables).toHaveLength(0);
      // A subtree removal may have disposed the source before model clear.
      // Repeating disposal must not free its edge geometry a second time.
      expect(() => current.source.dispose()).not.toThrow();
      for (const dispose of edgeDisposals) expect(dispose).toHaveBeenCalledOnce();
      expect(listenerCount(viewer, 'layout-transform-update')).toBe(layoutBaseline);
      expect(listenerCount(viewer, 'mode-changed')).toBe(modeBaseline);
    } finally {
      warning.mockRestore();
      handle.dispose();
    }
  });
  it('reset(false) rearms sources without releasing pools; reset(true) isolates failed sources', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const v = handle.viewer;
      await v.loadModel('reset.glb', { data: shareGlbBytes(), selfContained: true });
      const { tm, source, sourceDispose } = attachComponents(v);
      const reset = vi.spyOn(source, 'reset');
      const failure = new Error('source failure');
      const managerOnly = { reset: vi.fn(), dispose: vi.fn(() => { throw failure; }), pool: { dispose: vi.fn() } };
      tm.sources.unshift(managerOnly as unknown as RVSource);
      const seen = new Set<unknown>([source]);
      tm.reset(false, seen);
      expect(reset).toHaveBeenCalledOnce(); expect(managerOnly.reset).toHaveBeenCalledOnce();
      expect(sourceDispose).not.toHaveBeenCalled(); expect(managerOnly.dispose).not.toHaveBeenCalled();
      expect(managerOnly.pool.dispose).not.toHaveBeenCalled();
      tm.reset(true, seen);
      expect(warning).toHaveBeenCalledWith('[loader] component dispose failed at "<manager>":', failure);
      expect(managerOnly.dispose).toHaveBeenCalledOnce(); expect(managerOnly.pool.dispose).toHaveBeenCalledOnce();
      expect(sourceDispose).not.toHaveBeenCalled(); expect(seen.has(managerOnly)).toBe(true);
      tm.sources.shift();
    } finally { warning.mockRestore(); handle.dispose(); }
  });

  it.each([false, true])('disposes nested components before clearDocument and reuses baked chunks (holdKept=%s)', async (holdKept) => {
    const b = await bootNestedViewer();
    const v = b.h.viewer;
    try {
      const data = await documentBytes([{ name: 'Machine_1', id: 'plc-machine', url: OUTER_URL }]);
      const load = (name: string, hold = false) => loadAuthoringModel(v, name, {
        identity: {}, keepBaked: true, holdKept: hold, data,
      });
      expect((await load('first.glb')).ok).toBe(true);
      const machine = findByName(v.currentModelRoot!, 'Machine_1')!;
      const cell = findByName(machine, 'Cell_1')!;
      const slide = findByName(cell, 'Slide')!;
      const registry = v.registry!;
      const drive = registry.getByPath<RVDrive>('Drive', registry.getPathForNode(slide)!)!;
      expect(drive.node).toBe(slide);
      const driveDispose = vi.spyOn(drive, 'dispose');
      const probes = [machine, cell].map(node => {
        const path = registry.getPathForNode(node);
        expect(path).toBeTruthy();
        const dispose = vi.fn();
        registry.register('DisposeProbe', path!, { dispose });
        return dispose;
      });
      const asset = v.placements.modelCache.peekBaked(INNER_URL)!;
      const oldInstance = v.bakeRegistry.instanceOf(cell)!;
      expect(oldInstance.baked).toBe(asset);
      const assetDispose = vi.spyOn(asset, 'dispose');
      const chunks = asset.chunks.map(({ geometry }) => ({
        geometry, position: geometry.getAttribute('position'), dispose: vi.spyOn(geometry, 'dispose'),
      }));
      expect(chunks.length).toBeGreaterThan(0);
      // Observe the reload's own clear. A separate clear would end the open kept window.
      const clear = vi.spyOn(v.placements, 'clearDocument');
      try {
        expect((await load('next.glb', holdKept)).ok).toBe(true);
        expect(clear).toHaveBeenCalledOnce();
        expect(clear).toHaveBeenCalledWith(expect.objectContaining({ keepBaked: true, holdKept }));
        for (const dispose of [driveDispose, ...probes]) {
          expect(dispose).toHaveBeenCalledOnce();
          expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(clear.mock.invocationCallOrder[0]);
        }
      } finally { clear.mockRestore(); }

      const nextCell = findByName(v.currentModelRoot!, 'Cell_1')!;
      const nextInstance = v.bakeRegistry.instanceOf(nextCell)!;
      expect(nextCell).not.toBe(cell);
      expect(nextInstance).not.toBe(oldInstance);
      expect(nextInstance.baked).toBe(asset);
      expect(asset.instances).toBe(1);
      expect(v.placements.modelCache.peekBaked(INNER_URL)).toBe(asset);
      expect(assetDispose).not.toHaveBeenCalled();
      expect(asset.disposed).toBe(false);
      const reused = new Set<Mesh['geometry']>();
      nextCell.traverse(node => { if (node instanceof Mesh) reused.add(node.geometry); });
      for (const { geometry, position, dispose } of chunks) {
        expect(dispose).not.toHaveBeenCalled();
        expect(reused.has(geometry)).toBe(true);
        expect(geometry.getAttribute('position')).toBe(position);
        expect(position.count).toBeGreaterThan(0);
      }
    } finally { b.h.dispose(); }
  });

  it('sweeps two roots once across all managers and continues after a throwing Lamp', async () => {
    const h = await createTestViewer('webgl', { desRunner: false });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const v = h.viewer;
      await v.loadModel('roots.glb', { data: shareGlbBytes(), selfContained: true });
      const second = new Object3D(); second.name = 'Second'; second.userData._rvModelRoot = true; v.scene.add(second);
      const child = new Object3D(); child.name = 'Nested'; second.add(child);
      const registry = v.registry!;
      for (const n of [second, child]) registry.registerNode(NodeRegistry.computeNodePath(n), n);
      const outerDispose = vi.fn(() => child.removeFromParent());
      const innerDispose = vi.fn();
      registry.register('OuterProbe', registry.getPathForNode(second)!, { dispose: outerDispose });
      registry.register('InnerProbe', registry.getPathForNode(child)!, { dispose: innerDispose });
      const error = new Error('manager failure');
      const failure = vi.fn(() => { throw error; });
      const lamp = { dispose: failure } as unknown as RVLamp;
      const label = { node: child, visual: null, dispose: vi.fn() };
      const lampPath = registry.getPathForNode(second)!;
      v.lampManager.register(lamp);
      registry.register('Lamp', lampPath, lamp);
      v.webLabelManager.register(label);
      registry.register('WebLabel', registry.getPathForNode(child)!, label);
      const current = attachComponents(v);
      // Leave one member in each population after the sweep, so clearAll
      // must use the same seen set even when dispose did not unregister it.
      vi.mocked(current.bodies[0].dispose).mockImplementationOnce(() => {});
      vi.mocked(current.movables[0].dispose).mockImplementationOnce(() => {});
      expect(current.tm.sources).toContain(current.source);
      const reset = vi.spyOn(current.tm, 'reset');
      v.clearModel();
      expect(reset).toHaveBeenCalledWith(true, expect.any(Set));
      expect(warning).toHaveBeenCalledWith(`[loader] component dispose failed at "${lampPath}":`, error);
      // Each must run in the sweep, including the detached child. A manager
      // fallback alone would also give a count of one, but only after reset starts.
      for (const dispose of [outerDispose, innerDispose, failure, label.dispose, current.sourceDispose, ...current.disposals]) {
        expect(dispose).toHaveBeenCalledOnce();
        expect(dispose.mock.invocationCallOrder[0]).toBeLessThan(reset.mock.invocationCallOrder[0]);
      }
      expect(RVFreeBody.bodies).toHaveLength(0);
      expect(RVMovable.movables).toHaveLength(0);
      expect(v.lampManager.size).toBe(0);
      expect(v.webLabelManager.size).toBe(0);
      expect(v.drives).toHaveLength(0);
      expect(second.parent).toBeNull(); expect(v.registry).toBeNull();
    } finally { warning.mockRestore(); h.dispose(); }
  });

  it('restores Toon before Lamp and button material disposal, freeing each material once', async () => {
    const h = await createTestViewer('webgl', { desRunner: false });
    try {
      const v = h.viewer;
      await v.loadModel('materials.glb', { data: shareGlbBytes(), selfContained: true });
      const root = v.currentModelRoot!;
      const registry = v.registry!;
      const originals: MeshStandardMaterial[] = [];
      const meshes: Mesh[] = [];
      const owned: ReturnType<typeof vi.spyOn>[] = [];
      const ctx: ComponentContext = { registry, root, scene: v.scene, signalStore: v.signalStore!, transportManager: v.transportManager!, lampManager: v.lampManager, sceneButtonManager: v.sceneButtonManager };
      for (const type of ['Lamp', 'SceneButtonMoveable']) {
        const original = new MeshStandardMaterial(); originals.push(original);
        const mesh = new Mesh(new BoxGeometry(), original); mesh.name = type; root.add(mesh); meshes.push(mesh);
        mesh.userData.realvirtual = { [type]: type === 'SceneButtonMoveable' ? { baseMaterial: { name: 'off' }, activeMaterial: { name: 'on' } } : {} };
        const path = NodeRegistry.computeNodePath(mesh); registry.registerNode(path, mesh);
        const component = type === 'Lamp' ? new RVLamp(mesh) : new RVSceneButtonMoveable(mesh);
        component.init(ctx); registry.register(type, path, component);
        const material = mesh.material as MeshStandardMaterial;
        if (material !== original) owned.push(vi.spyOn(material, 'dispose'));
        if (component instanceof RVSceneButtonMoveable) {
          expect(component.lightCapable).toBe(true);
          component.setLight(true);
          owned.push(vi.spyOn(mesh.material as MeshStandardMaterial, 'dispose'));
          component.setLight(false);
        }
      }
      const originalDisposals = originals.map(m => vi.spyOn(m, 'dispose'));
      v['_toon'].enable(root);
      v.clearModel();
      meshes.forEach((mesh, i) => expect(mesh.material).toBe(originals[i]));
      for (const dispose of [...owned, ...originalDisposals]) expect(dispose).toHaveBeenCalledOnce();
    } finally { h.dispose(); }
  });

  it('LoadStack only notifies disposal once', () => {
    const stack = new RVLoadStack(new Object3D());
    const changed = vi.fn(); stack.subscribeChanges(changed);
    const templateChanged = vi.fn(); const off = subscribeLoadStackTemplates(templateChanged);
    try {
      stack.dispose(); stack.dispose();
      expect(changed).toHaveBeenCalledOnce(); expect(templateChanged).toHaveBeenCalledOnce();
    } finally { off(); }
    const panel = new RVWebOperatorPanel(new Object3D());
    panel.dispose(); panel.dispose();
  });

});

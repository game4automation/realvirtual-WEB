// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import '../src/core/engine/rv-scene-loader';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { getComponentInstances } from '../src/core/engine/rv-component-registry';
import type { DeferredPlacementEntry } from '../src/core/engine/rv-placement-instancer';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { RVLamp } from '../src/core/engine/rv-lamp';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { getRegisteredSimulationResets, RVSimulationReset } from '../src/core/engine/rv-simulation-reset';
import { getRegisteredWebSoundEvents, RVWebSoundEvent } from '../src/core/engine/rv-web-sound-event';
import { slotDeclared } from '../src/core/engine/rv-slot-io';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { bootRealLoaderViewer, dataUrlOf, plainBytes, referenceNode, type Booted } from './helpers/nested-placement-fixture';

let booted: Booted | null = null;
afterEach(() => {
  booted?.h.dispose(); booted = null;
  vi.restoreAllMocks(); resetProblemsForTests();
});

async function loadAuthoredSurface(extraComponents: Record<string, unknown> = {}, enabled = true) {
  const asset = new Group(); asset.name = 'BeltAsset';
  const mesh = new Mesh(new BoxGeometry(4, .4, 2), new MeshStandardMaterial());
  mesh.name = 'Belt'; mesh.position.set(1, .2, 0); asset.add(mesh);
  const url = dataUrlOf(await objectToGlb(asset));
  const document = new Group(); document.name = 'Layout';
  const reference = referenceNode('BeltReference', 'p', url, true, [3, 0, 0], 'belt');
  reference.userData.realvirtual.AssetReference.enabled = enabled;
  reference.userData.realvirtual.TransportSurface = { TransportDirection: { x: 1, y: 0, z: 0 } };
  Object.assign(reference.userData.realvirtual, extraComponents);
  document.add(reference);
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  // A first load installs the viewer's ComponentEventDispatcher, which owns a
  // selection listener independently of surfaces. Include it in the baseline
  // using a component-free document; the authored load still takes both passes.
  await viewer.loadModel('baseline-layout.glb', { data: await plainBytes() });
  await viewer.whenSceneReady();
  expect(viewer.componentEventDispatcher).not.toBeNull();
  // The emitter has no public listener counter; inspect its existing listener set
  // to include subscriptions from BOTH normal load passes (including stale ones).
  const selectionListeners = () => (viewer as unknown as {
    listeners: Map<string, Set<unknown>>;
  }).listeners.get('selection-changed')?.size ?? 0;
  const baselineListeners = selectionListeners();
  await viewer.loadModel('authored-root.glb', { data: await objectToGlb(document) });
  await viewer.whenSceneReady();
  const root = viewer.registry!.getNodeByAddress('p')!;
  const entry: DeferredPlacementEntry = {
    node: root, id: 'p', occurrence: 'p', label: root.name, ref: { catalogId: 'belt', glbUrl: url },
  };
  const surface = viewer.registry!.getByPath<RVTransportSurface>('TransportSurface', viewer.registry!.getPathForNode(root)!)!;
  return { viewer, root, entry, surface, selectionListeners, baselineListeners };
}

function expectRealExtent(surface: RVTransportSurface) {
  // updateAABB consumes the contact extents captured during init; it
  // does not discover geometry. No simulation tick or wall clock is required.
  surface.updateAABB();
  expect(surface.aabb.halfSize.x).toBeCloseTo(2, 6);
  expect(surface.aabb.halfSize.y).toBeCloseTo(.2, 6);
  expect(surface.aabb.halfSize.z).toBeCloseTo(1, 6);
}

describe('document-authored placement-root surface initialization', () => {
  // 30 s (about 3x the slowest isolated run), not the 15 s default: two real GLB loads with bake: 3.4-7.2 s isolated; a loaded browser shard (4 workers) ran it past 15 s (2729 Z16 / nightly 15.12.).
  it('uses the origin/main initialization order and geometry on normal load', { timeout: 30_000 }, async () => {
    // Changed: normal load keeps main's complete init order and never retires an
    // instance during integration. Its existing duplicate defect is out of scope.
    const init = vi.spyOn(RVTransportSurface.prototype, 'init');
    const dispose = vi.spyOn(RVTransportSurface.prototype, 'dispose');
    const { viewer, surface } = await loadAuthoredSurface();
    expectRealExtent(surface);
    expect(init.mock.contexts.at(-1)).toBe(surface);
    expect(dispose).not.toHaveBeenCalled();
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('disposes each root instance once on switch even when registered under multiple types', async () => {
    // Changed: alias deduplication belongs to switch teardown, not normal load.
    const originalInit = RVTransportSurface.prototype.init;
    vi.spyOn(RVTransportSurface.prototype, 'init').mockImplementation(function (this: RVTransportSurface, context) {
      originalInit.call(this, context);
      context.registry.register('AuthoredSurfaceAlias', context.registry.getPathForNode(this.node)!, this);
    });
    const dispose = vi.spyOn(RVTransportSurface.prototype, 'dispose');
    const { viewer, root, entry, selectionListeners, baselineListeners } = await loadAuthoredSurface();
    const old = [...getComponentInstances(root)];
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    expect(await viewer.placements.disablePlacement(entry)).toEqual([root]);
    for (const component of old) expect(dispose.mock.contexts.filter(context => context === component)).toHaveLength(1);
    const fresh = viewer.registry!.getByPath<RVTransportSurface>('TransportSurface', viewer.registry!.getPathForNode(root)!)!;
    expect(old).not.toContain(fresh);
    expect(viewer.registry!.getByPath('AuthoredSurfaceAlias', viewer.registry!.getPathForNode(root)!)).toBe(fresh);
    expect(getComponentInstances(root)).toEqual([fresh]);
    expect(viewer.transportManager!.surfaces).toEqual([fresh]);
    expect(selectionListeners()).toBe(baselineListeners + 1);
  });

  it.each([
    { type: 'SimulationReset', field: 'SignalReset', prototype: RVSimulationReset.prototype, registered: getRegisteredSimulationResets },
    { type: 'WebSoundEvent', field: 'Signal', prototype: RVWebSoundEvent.prototype, registered: getRegisteredWebSoundEvents },
  ])('reconstructs $type and its slot registrations on every switch', async ({ type, field, prototype, registered }) => {
    // Changed: no authored instance or subscription survives off or on.
    const dispose = vi.spyOn(prototype, 'dispose');
    const { viewer, root, entry, selectionListeners, baselineListeners } = await loadAuthoredSurface({ [type]: {} });
    for (let toggle = 0; toggle < 3; toggle++) {
      for (const enabled of [false, true]) {
        const old = [...registered()];
        viewer.placements.setEnabledAssignments(new Map([['p', enabled]]));
        const changed = enabled ? await viewer.placements.enablePlacement(entry) : await viewer.placements.disablePlacement(entry);
        expect(changed).toEqual([root]);
        for (const component of old) {
          expect(dispose.mock.contexts.filter(context => context === component)).toHaveLength(1);
          expect(slotDeclared(component, field)).toBeNull();
        }
        const fresh = [...registered()];
        expect(fresh).toHaveLength(1);
        expect(old).not.toContain(fresh[0]);
        expect(slotDeclared(fresh[0], field)).not.toBeNull();
        expect(getComponentInstances(root)).toHaveLength(2);
        expect(getComponentInstances(root)).toContain(fresh[0]);
        expect(selectionListeners()).toBe(baselineListeners + 1);
      }
    }
  });

  it('recreates fresh-load surface state through three off/on cycles with one subscription and the same bake', async () => {
    // Changed: compare off with a real enabled:false load, then require exactly
    // one fresh, geometry-initialized instance on each subsequent switch.
    const { viewer, root, entry, surface, selectionListeners, baselineListeners } = await loadAuthoredSurface({}, false);
    surface.updateAABB();
    const disabledExtent = surface.aabb.halfSize.toArray();
    let previous = surface;
    let baked: unknown;
    for (let toggle = 0; toggle < 3; toggle++) {
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      expect(await viewer.placements.enablePlacement(entry)).toEqual([root]);
      const current = viewer.registry!.getByPath<RVTransportSurface>('TransportSurface', viewer.registry!.getPathForNode(root)!)!;
      expect(current).not.toBe(previous);
      expectRealExtent(current);
      expect(getComponentInstances(root)).toEqual([current]);
      expect(viewer.transportManager!.surfaces).toEqual([current]);
      const instance = viewer.placements.instanceOf(root)!;
      if (baked) expect(instance.baked).toBe(baked); else baked = instance.baked;
      expect(selectionListeners()).toBe(baselineListeners + 1);
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      expect(await viewer.placements.disablePlacement(entry)).toEqual([root]);
      previous = viewer.registry!.getByPath<RVTransportSurface>('TransportSurface', viewer.registry!.getPathForNode(root)!)!;
      expect(previous).not.toBe(current);
      previous.updateAABB();
      expect(previous.aabb.halfSize.toArray()).toEqual(disabledExtent);
      expect(viewer.placements.instanceOf(root)).toBeNull();
      expect(root.children).toEqual([]);
      expect(getComponentInstances(root)).toEqual([previous]);
      expect(viewer.transportManager!.surfaces).toEqual([previous]);
      expect(selectionListeners()).toBe(baselineListeners + 1);
      expect(viewer.registry!.getNodeByAddress('p')).toBe(root);
      expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    }
  });

  it('reconstructs an authored Sensor AABB from placed geometry and restores the disabled-load AABB', async () => {
    const { viewer, root, entry } = await loadAuthoredSurface({ Sensor: { UseRaycast: false } }, false);
    const sensor = () => viewer.registry!.getByPath<RVSensor>('Sensor', viewer.registry!.getPathForNode(root)!)!;
    const disabled = sensor();
    const extent = disabled.aabb.halfSize.toArray();
    viewer.placements.setEnabledAssignments(new Map([['p', true]]));
    await viewer.placements.enablePlacement(entry);
    const enabled = sensor();
    expect(enabled).not.toBe(disabled);
    enabled.updateAABB();
    expect(enabled.aabb.halfSize.toArray()).toEqual([2, .2, 1].map(value => expect.closeTo(value, 6)));
    expect(viewer.transportManager!.sensors).toEqual([enabled]);
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(sensor()).not.toBe(enabled);
    expect(sensor().aabb.halfSize.toArray()).toEqual(extent);
    expect(viewer.transportManager!.sensors).toEqual([sensor()]);
    expect(getComponentInstances(root)).toHaveLength(2);
  });

  it('initializes an authored Lamp against the new mesh on each enable', async () => {
    const { viewer, root, entry } = await loadAuthoredSurface({ Lamp: { LampOn: true } }, false);
    const lamp = () => viewer.registry!.getByPath<RVLamp>('Lamp', viewer.registry!.getPathForNode(root)!)!;
    let previous = lamp();
    for (let toggle = 0; toggle < 3; toggle++) {
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      await viewer.placements.enablePlacement(entry);
      expect(lamp()).not.toBe(previous);
      const meshes: Mesh[] = [];
      root.traverse(node => { if ((node as Mesh).isMesh && node.userData._rvLampMesh) meshes.push(node as Mesh); });
      expect(meshes).toHaveLength(1);
      lamp().setDisplayedLit(true);
      expect((meshes[0].material as MeshStandardMaterial).emissiveIntensity).toBeGreaterThan(0);
      expect(viewer.lampManager.size).toBe(1);
      expect(getComponentInstances(root)).toHaveLength(2);
      previous = lamp();
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      await viewer.placements.disablePlacement(entry);
      expect(lamp()).not.toBe(previous);
      previous = lamp();
      expect(root.children).toEqual([]);
    }
  });
});

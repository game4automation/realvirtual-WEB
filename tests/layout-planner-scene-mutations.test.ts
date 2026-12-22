// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Tests for layout-planner/scene-mutations.ts — the pure module functions
 * extracted from LayoutPlannerPlugin in Plan-177 Phase 8.
 *
 * Exercises addPlacedToScene + removePlacedFromScene + resolveUniqueName
 * via a minimal `SceneMutationDeps` mock that captures hierarchy + the
 * registry / drives / transport-manager side-effects observable from
 * outside the module.
 */
import { describe, test, expect, vi } from 'vitest';
import { Group, Mesh, BoxGeometry, MeshBasicMaterial, Scene } from 'three';
import type { Object3D } from 'three';

import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import {
  addPlacedToScene,
  addSplatPlacedToScene,
  adoptPlacedNode,
  removePlacedFromScene,
  resolveUniqueName,
  prepPlacedVisual,
  registerPlaced,
  type SceneMutationDeps,
} from '../src/plugins/layout-planner/scene-mutations';

// ─── Helpers ────────────────────────────────────────────────────────────

function makeMesh(name = 'mesh'): Mesh {
  const m = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
  m.name = name;
  return m;
}

function makeClone(name: string): Group {
  const g = new Group();
  g.name = name;
  g.add(makeMesh(name + '_geo'));
  return g;
}

interface MockViewer {
  scene: Scene;
  registry: {
    registerNode: ReturnType<typeof vi.fn>;
    unregisterSubtree: ReturnType<typeof vi.fn>;
    getPathForNode: ReturnType<typeof vi.fn>;
  } | null;
  signalStore: object | null;
  transportManager: {
    sensors: { node: Object3D }[];
    surfaces: { node: Object3D }[];
    sources: { node: Object3D }[];
    sinks: { node: Object3D }[];
    grips: { node: Object3D }[];
    gripTargets: { node: Object3D }[];
  } | null;
  drives: { node: Object3D }[];
  rebuildGroupedBvh: ReturnType<typeof vi.fn>;
  raycastManager: {
    addAuxRaycastTarget: ReturnType<typeof vi.fn>;
    removeAuxRaycastTarget: ReturnType<typeof vi.fn>;
  } | null;
  getPlugin: ReturnType<typeof vi.fn>;
}

function makeMockViewer(): MockViewer {
  return {
    scene: new Scene(),
    registry: {
      registerNode: vi.fn(),
      unregisterSubtree: vi.fn(() => new Set<string>()),
      getPathForNode: vi.fn(() => null),
    },
    signalStore: null, // null disables processExtras path
    transportManager: null,
    drives: [],
    rebuildGroupedBvh: vi.fn(),
    raycastManager: {
      addAuxRaycastTarget: vi.fn(),
      removeAuxRaycastTarget: vi.fn(),
    },
    getPlugin: vi.fn(),
  };
}

interface TestHarness {
  viewer: MockViewer;
  modelRoot: Group;
  layoutRoot: Group;
  objectMap: Map<string, Object3D>;
  idByObject: WeakMap<Object3D, string>;
  transformControls: { detach: ReturnType<typeof vi.fn> };
  deps: SceneMutationDeps;
}

function makeHarness(opts: { withModelRoot?: boolean } = {}): TestHarness {
  const viewer = makeMockViewer();
  const layoutRoot = new Group();
  layoutRoot.name = '_layoutRoot';
  viewer.scene.add(layoutRoot);

  let modelRoot: Group;
  if (opts.withModelRoot !== false) {
    modelRoot = new Group();
    modelRoot.name = 'modelRoot';
    viewer.scene.add(modelRoot);
  } else {
    modelRoot = null as unknown as Group;
  }

  const objectMap = new Map<string, Object3D>();
  const idByObject = new WeakMap<Object3D, string>();
  const transformControls = { detach: vi.fn() };

  const deps: SceneMutationDeps = {
    getViewer: () => viewer as never,
    objectMap,
    idByObject,
    getLayoutRoot: () => layoutRoot,
    getTransformControls: () => transformControls as never,
    getModelRoot: () => modelRoot,
  };

  return { viewer, modelRoot, layoutRoot, objectMap, idByObject, transformControls, deps };
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe('layout-planner/scene-mutations', () => {
  describe('addPlacedToScene', () => {
    test('parents clone under the model root when present', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(clone.parent).toBe(h.modelRoot);
      expect(h.modelRoot.children).toContain(clone);
    });

    test('re-links the bake nesting of the clone AFTER parenting it (plan-774)', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      const parents: (Object3D | null)[] = [];
      const relinkSubtree = vi.fn((node: Object3D) => { parents.push(node.parent); });
      h.deps.getBakeRegistry = () => ({ instanceOf: () => null, relinkSubtree }) as never;
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(relinkSubtree).toHaveBeenCalledWith(clone);
      expect(parents[0]).toBe(h.modelRoot);
    });

    test('falls back to layoutRoot when no model root is available', () => {
      const h = makeHarness({ withModelRoot: false });
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(clone.parent).toBe(h.layoutRoot);
    });

    test('writes layout metadata onto clone + every descendant', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(clone.userData._layoutObject).toBe(true);
      expect(clone.userData._layoutId).toBe('id-1');
      const lo = (clone.userData.realvirtual as { LayoutObject: { Label: string; CatalogId: string; Locked: boolean } }).LayoutObject;
      expect(lo).toEqual({ Label: 'Belt', CatalogId: 'cat:belt', Locked: false });
      // Descendant mesh also marked
      const mesh = clone.children[0];
      expect(mesh.userData._layoutObject).toBe(true);
    });

    test('records the placement in objectMap and idByObject', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(h.objectMap.get('id-1')).toBe(clone);
      expect(h.idByObject.get(clone)).toBe('id-1');
    });

    test('registers every Mesh as an auxiliary raycast target', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(h.viewer.raycastManager!.addAuxRaycastTarget).toHaveBeenCalled();
      const calls = h.viewer.raycastManager!.addAuxRaycastTarget.mock.calls;
      // Every Mesh under clone → one call per mesh, all targeting clone
      expect(calls.length).toBeGreaterThan(0);
      for (const [, target] of calls) {
        expect(target).toBe(clone);
      }
    });
  });

  // The drag-preview model splits add into a VISUAL-prep half (run eagerly when
  // a drag starts) and a REGISTRATION half (run at drop/commit on the SAME node).
  describe('prepPlacedVisual / registerPlaced split', () => {
    test('prepPlacedVisual parents + marks but does NOT register', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      prepPlacedVisual(h.deps, clone, 'id-1', 'Belt', 'cat:belt');

      // Visual prep ran: parented + markers.
      expect(clone.parent).toBe(h.modelRoot);
      expect(clone.userData._layoutObject).toBe(true);
      expect(clone.userData._layoutId).toBe('id-1');
      // Visibility is owned by the planner, not prep.
      expect(clone.visible).toBe(true);
      // Registration did NOT run: not in objectMap, no aux raycast targets.
      expect(h.objectMap.has('id-1')).toBe(false);
      expect(h.viewer.raycastManager!.addAuxRaycastTarget).not.toHaveBeenCalled();
    });

    test('registerPlaced registers a prepped node into objectMap + raycast', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      prepPlacedVisual(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      registerPlaced(h.deps, clone, 'id-1', 'Belt', 'cat:belt');

      expect(h.objectMap.get('id-1')).toBe(clone);
      expect(h.idByObject.get(clone)).toBe('id-1');
      expect(h.viewer.raycastManager!.addAuxRaycastTarget).toHaveBeenCalled();
    });

    test('registerPlaced clears _isGhost on the whole subtree before registering', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      // Simulate a preview node: ghost-flagged root + child.
      clone.userData._isGhost = true;
      clone.children[0].userData._isGhost = true;
      prepPlacedVisual(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      registerPlaced(h.deps, clone, 'id-1', 'Belt', 'cat:belt');

      expect(clone.userData._isGhost).toBeUndefined();
      expect(clone.children[0].userData._isGhost).toBeUndefined();
    });

    test('registerPlaced restores the SSAO layer (undoes markNoAO)', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      // Simulate markNoAO: replace the layer mask (drops layer 0).
      clone.layers.set(3);
      clone.children[0].layers.set(3);
      expect(clone.layers.isEnabled(0)).toBe(false);

      prepPlacedVisual(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      registerPlaced(h.deps, clone, 'id-1', 'Belt', 'cat:belt');

      expect(clone.layers.isEnabled(0)).toBe(true);
      expect(clone.children[0].layers.isEnabled(0)).toBe(true);
    });

    test('addPlacedToScene({alreadyPrepared:true}) skips prep but still registers', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      // alreadyPrepared means the caller did NOT run prep — so the node is NOT
      // parented and has no markers, yet registration must still wire it up.
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt', { alreadyPrepared: true });

      // Prep skipped → not parented under model root.
      expect(clone.parent).toBeNull();
      // Registration ran → objectMap + raycast.
      expect(h.objectMap.get('id-1')).toBe(clone);
      expect(h.viewer.raycastManager!.addAuxRaycastTarget).toHaveBeenCalled();
    });

    test('addPlacedToScene (no opts) still runs the full combined pipeline', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      // Combined: parented AND registered (the pre-split behavior).
      expect(clone.parent).toBe(h.modelRoot);
      expect(h.objectMap.get('id-1')).toBe(clone);
    });
  });

  describe('resolveUniqueName: file extension in the root name', () => {
    test('PalletSinkglb and PalletSink.glb both place as PalletSink, then _1', () => {
      const h = makeHarness();
      const a = makeClone('PalletSinkglb');
      h.modelRoot.add(a);
      resolveUniqueName(h.deps, a, 'Pallet Sink');
      expect(a.name).toBe('PalletSink');
      const b = makeClone('PalletSink.glb');
      h.modelRoot.add(b);
      resolveUniqueName(h.deps, b, 'Pallet Sink');
      expect(b.name).toBe('PalletSink_1');
    });

    test('a bare name ending in glb that does not match the label is kept', () => {
      const h = makeHarness();
      const a = makeClone('Conveyorglb');
      h.modelRoot.add(a);
      resolveUniqueName(h.deps, a, 'Pallet Sink');
      expect(a.name).toBe('Conveyorglb');
    });
  });

  describe('resolveUniqueName', () => {
    test('keeps the name unchanged when no collision exists', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone);
      expect(clone.name).toBe('belt');
    });

    test('suffixes _1, _2, ... when siblings share the base name (plan-758: first free, from 1)', () => {
      const h = makeHarness();
      // Pre-populate model root with siblings that already use "belt".
      const sibling1 = makeClone('belt');
      const sibling2 = makeClone('belt_1');
      h.modelRoot.add(sibling1);
      h.modelRoot.add(sibling2);

      const clone = makeClone('belt');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone);
      expect(clone.name).toBe('belt_2');
    });

    test('fills a gap rather than taking max+1', () => {
      const h = makeHarness();
      h.modelRoot.add(makeClone('belt'));
      h.modelRoot.add(makeClone('belt_2'));

      const clone = makeClone('belt');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone);
      expect(clone.name).toBe('belt_1');
    });

    test('counts a placement root that lives under ANOTHER parent (reloaded document)', () => {
      // A reloaded document keeps its placements one level below the model
      // root; a live drop lands directly under it. The two must still not
      // share a name (2026-09-30: multi-select paste after reload).
      const h = makeHarness();
      const layout = new Group();
      layout.name = 'Layout';
      h.modelRoot.add(layout);
      const reloaded = makeClone('belt');
      layout.add(reloaded);
      h.objectMap.set('reloaded', reloaded);

      const clone = makeClone('belt');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone);
      expect(clone.name).toBe('belt_1');
    });

    test('never strips a digit suffix the asset itself carries', () => {
      const h = makeHarness();
      const clone = makeClone('Conveyor_2000');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone);
      expect(clone.name).toBe('Conveyor_2000');
    });

    test('returns silently when there is no model root', () => {
      const h = makeHarness({ withModelRoot: false });
      const clone = makeClone('belt');
      resolveUniqueName(h.deps, clone);
      expect(clone.name).toBe('belt');
    });

    test('falls back to the catalog label when the GLB root is a glTF wrapper', () => {
      // Assets saved before the exportAssetGlb fix really are rooted at
      // `AuxScene_1` (one level per editor round trip). Without the fallback
      // the placement would be labelled `AuxScene_1` in the hierarchy.
      const h = makeHarness();
      for (const wrapper of ['AuxScene', 'AuxScene_1', 'AuxScene_1_1', '__root__']) {
        const clone = makeClone(wrapper);
        h.modelRoot.add(clone);
        resolveUniqueName(h.deps, clone, 'Gearbox Cell');
        expect(clone.name).toBe('Gearbox Cell');
        h.modelRoot.remove(clone);
      }
    });

    test('a real GLB root name still wins over the catalog label', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone, 'Conveyor 2m');
      expect(clone.name).toBe('belt');
    });

    test('returns silently when registry is unavailable', () => {
      const h = makeHarness();
      h.viewer.registry = null;
      const clone = makeClone('belt');
      h.modelRoot.add(clone);
      resolveUniqueName(h.deps, clone);
      // No throw, name unchanged
      expect(clone.name).toBe('belt');
    });
  });

  describe("naming: 'keep' (plan-758 — record is the truth)", () => {
    test('registerPlaced with keep leaves a colliding name alone and reports it', () => {
      resetProblemsForTests();
      const h = makeHarness();
      h.viewer.signalStore = null;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      h.modelRoot.add(makeClone('belt'));
      const clone = makeClone('belt');
      h.modelRoot.add(clone);

      registerPlaced(h.deps, clone, 'id-keep', 'belt', 'cat:belt', 'full', { naming: 'keep' });

      expect(clone.name).toBe('belt');
      const problems = getProblems().filter((p) => p.code === 'placement-name-collision');
      expect(problems.map((p) => p.id)).toEqual(['placement-name-collision:id-keep']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('placement name collision "belt"'));
      warn.mockRestore();
    });

    test('registerPlaced with keep is silent when the recorded name is free', () => {
      resetProblemsForTests();
      const h = makeHarness();
      h.viewer.signalStore = null;
      const clone = makeClone('belt_7');
      h.modelRoot.add(clone);

      registerPlaced(h.deps, clone, 'id-keep', 'belt_7', 'cat:belt', 'full', { naming: 'keep' });

      expect(clone.name).toBe('belt_7');
      expect(getProblems().filter((p) => p.code === 'placement-name-collision')).toHaveLength(0);
    });

    test('a stored placement named PalletSinkglb keeps that name on load (record is the truth)', () => {
      resetProblemsForTests();
      const h = makeHarness();
      h.viewer.signalStore = null;
      const clone = makeClone('PalletSinkglb');
      h.modelRoot.add(clone);

      registerPlaced(h.deps, clone, 'id-old', 'Pallet Sink', 'cat:sink', 'full', { naming: 'keep' });

      expect(clone.name).toBe('PalletSinkglb');
    });

    test('adoptPlacedNode reports a duplicate among adopted siblings and renames nothing', () => {
      resetProblemsForTests();
      const h = makeHarness();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const a = makeClone('Belt');
      const b = makeClone('Belt');
      h.modelRoot.add(a);
      h.modelRoot.add(b);

      adoptPlacedNode(h.deps, a, 'id-a', 'Belt', 'cat:belt');
      adoptPlacedNode(h.deps, b, 'id-b', 'Belt', 'cat:belt');

      expect(a.name).toBe('Belt');
      expect(b.name).toBe('Belt');
      const ids = getProblems().filter((p) => p.code === 'placement-name-collision').map((p) => p.id).sort();
      expect(ids).toEqual(['placement-name-collision:id-a', 'placement-name-collision:id-b']);
      warn.mockRestore();
    });
  });

  describe('removePlacedFromScene', () => {
    test('removes the clone from its parent and clears objectMap', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      expect(clone.parent).not.toBeNull();

      removePlacedFromScene(h.deps, 'id-1');
      expect(clone.parent).toBeNull();
      expect(h.objectMap.has('id-1')).toBe(false);
      expect(h.idByObject.get(clone)).toBeUndefined();
    });

    test('detaches the active transform gizmo', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      removePlacedFromScene(h.deps, 'id-1');
      expect(h.transformControls.detach).toHaveBeenCalledTimes(1);
    });

    test('unregisters auxiliary raycast targets for every Mesh', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');
      const addedCount = h.viewer.raycastManager!.addAuxRaycastTarget.mock.calls.length;

      removePlacedFromScene(h.deps, 'id-1');
      expect(h.viewer.raycastManager!.removeAuxRaycastTarget).toHaveBeenCalledTimes(addedCount);
    });

    test('is a silent no-op when id is unknown', () => {
      const h = makeHarness();
      // Should not throw, should not call gizmo.detach
      removePlacedFromScene(h.deps, 'does-not-exist');
      expect(h.transformControls.detach).not.toHaveBeenCalled();
    });

    test('filters transport-manager component arrays when registry path matches', () => {
      const h = makeHarness();
      const clone = makeClone('belt');
      addPlacedToScene(h.deps, clone, 'id-1', 'Belt', 'cat:belt');

      // Now wire a transport-manager AND make registry report a removed path.
      const removedPath = 'modelRoot/belt';
      h.viewer.transportManager = {
        sensors: [{ node: clone }, { node: makeClone('keep') }],
        surfaces: [],
        sources: [],
        sinks: [],
        grips: [],
        gripTargets: [],
      };
      // Spy the same removedPaths set the production code will read
      h.viewer.registry!.unregisterSubtree = vi.fn(() => new Set([removedPath]));
      // Stub computeNodePath via the NodeRegistry static call
      // (the production code calls NodeRegistry.computeNodePath). We don't
      // need to mock the static here — it works on real Three.js nodes.
      // But we DO need our `clone` to resolve to `removedPath`, so name it:
      clone.name = 'belt';
      // Re-register so name change is reflected
      removePlacedFromScene(h.deps, 'id-1');

      // The keep entry is retained (its computeNodePath is "keep", not the
      // removedPath). The clone entry should be filtered out — but only when
      // its computed path matches the removed path. With a fresh Scene >
      // modelRoot > belt the path is 'modelRoot/belt'. The keep sensor's
      // node has no parent, so its path won't match. Therefore the keep
      // sensor survives and the array shrinks to length 1.
      expect(h.viewer.transportManager.sensors.length).toBe(1);
    });
  });

  describe('addSplatPlacedToScene', () => {
    test('marks splat metadata and registers via NodeRegistry', () => {
      const h = makeHarness();
      const container = new Group();
      container.name = 'orig';
      addSplatPlacedToScene(h.deps, container, 'sid-1', 'Splatty', 'cat:splat', 'blob:abc');
      expect(container.userData._isSplat).toBe(true);
      expect(container.userData._splatUrl).toBe('blob:abc');
      expect(container.userData._layoutObject).toBe(true);
      expect(container.userData._layoutId).toBe('sid-1');
      expect(container.name).toBe('Splatty');
      expect(h.objectMap.get('sid-1')).toBe(container);
      expect(h.viewer.registry!.registerNode).toHaveBeenCalled();
    });
  });
});

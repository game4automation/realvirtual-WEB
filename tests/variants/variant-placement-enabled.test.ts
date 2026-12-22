// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2405 §9.1, Phase 2 step 1: load-time suppression and the transaction seam.
 * Step 2 supplies disablePlacement/enablePlacement. Its §9.1 cases still wait:
 * A -> B -> A counters and id index, re-enable without rebake, root-component
 * removal/restoration, and feature activation on the newly enabled content.
 * Phase 3 supplies apply/rollback, base edits, undo/redo and their reset counts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../../src/core/engine/rv-scene-loader';
import '../../src/behaviors/Conveyor';
import rvOdt from '../../schema/v1/rv-odt.json';
import {
  getAssetReference, getDeferredPlacement, markDeferredPlacement, MAX_REFERENCE_DEPTH,
  setAssetReference, setAssetOverrides, type AssetReference,
} from '../../src/core/engine/rv-asset-reference';
import { RV_PLACEMENT_DISABLED_KEY } from '../../src/core/engine/rv-authored-keys';
import { BakeRegistry, carriedRootKeysOf } from '../../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../../src/core/engine/rv-uber-material';
import {
  collectDeferredPlacements, collectNestedReferences, placementSwitchRefusal,
  PlacementInstancer, type DeferredPlacementEntry,
} from '../../src/core/engine/rv-placement-instancer';
import { compose } from '../../src/core/engine/rv-glb-compose';
import {
  buildMissingReferencePlaceholder, isMissingReferencePlaceholder,
} from '../../src/core/engine/rv-missing-reference-placeholder';
import {
  getProblems, resetProblemsForTests,
} from '../../src/core/hmi/problems-store';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { bakeIntoGlb } from '../../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../../src/core/hmi/scene/rv-scene-edits';
import { exportAssetGlb, sanitizeUserDataForExport } from '../../src/core/editor/rv-asset-glb-export';
import { markReferencesEmbedded, unflattenReferences } from '../../src/core/engine/rv-glb-flatten';
import { identityIdOf, seededNodeIdOf } from '../../src/core/engine/rv-decode-identity';
import { getNodeId } from '../../src/core/engine/rv-node-id';
import { adoptPlacementIdentity } from '../../src/core/engine/rv-subtree-instantiate';
import { registerMaterializedPlacement } from '../../src/core/engine/rv-placement-integrate';
import {
  extrasMaterialFlowTypes, resolveNodeMaterialFlows,
} from '../../src/core/material-flow/registry';
import { sceneNodeMaterialFlows } from '../../src/core/material-flow/scene-flow-discovery';
import {
  registerLibrarySourceProvider, type LibrarySource,
} from '../../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import { getComponentInstances, registerComponent, type RVComponent } from '../../src/core/engine/rv-component-registry';
import { ModelCache } from '../../src/core/engine/rv-model-cache';
import { RVGrip } from '../../src/core/engine/rv-grip';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { RVDynamicAxis } from '../../src/core/engine/rv-dynamic-axis';
import { trackInitWork } from '../../src/core/engine/rv-init-work';
import type { PlacementInstancerDeps } from '../../src/core/engine/rv-placement-instancer';
import {
  bootNestedViewer, CELL_REF_NODE_ID, INNER_URL, MANY_URL, OUTER_URL, SELF_URL,
  jsonNodes, makeFakeLoader, makeInner, referenceNode, type Booted,
} from '../helpers/nested-placement-fixture';

// Step 2 now supplies the lifecycle cases listed as open in the step-1 notes above.
const probes: Array<RVComponent & { Value: number; init: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> = [];
for (const type of ['PlacementSwitchProbe', 'PlacementSwitchOtherProbe']) registerComponent({
  type, schema: { Value: { type: 'number', default: 0 } }, capabilities: { carriesToPlacementRoot: true },
  create: node => {
    const probe = { node, Value: 0, isOwner: true, init: vi.fn(), dispose: vi.fn() };
    probes.push(probe);
    return probe;
  },
});

const cleanups: Array<() => void> = [];
let booted: Booted | null = null;
afterEach(() => {
  booted?.h.dispose(); booted = null;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
  resetProblemsForTests();
  probes.length = 0;
});

function setEnabled(node: Object3D, enabled: boolean): void {
  setAssetReference(node, { ...getAssetReference(node)!, enabled });
}

/** Same real cache / inline pick port / fake GLTF seam as placement-instancer.test.ts. */
function world(change?: (scene: Group, url: string) => void, deps?: Partial<PlacementInstancerDeps>) {
  const fake = makeFakeLoader();
  const loader = {
    loadAsync: async (url: string) => {
      const gltf = await fake.loader.loadAsync(url);
      change?.(gltf.scene, url);
      return gltf;
    },
  } as unknown as GLTFLoader;
  const registry = new BakeRegistry();
  const uber = new RVUberMaterial(false);
  const refused = vi.fn();
  const capped = vi.fn();
  const missing = vi.fn((entry: DeferredPlacementEntry) => {
    entry.node.add(buildMissingReferencePlaceholder({ label: 'Missing' }));
  });
  const reresolved = vi.fn();
  const instancer = new PlacementInstancer({
    bakeRegistry: () => registry, loader, uber: () => uber,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
    onNestedRefused: refused, onCapReached: capped, missingDefault: missing,
    onReresolve: reresolved,
    ...deps,
  });
  const scene = new Group();
  cleanups.push(() => { instancer.clearDocument({ documentRoots: [scene] }); instancer.dispose(); uber.dispose(); });
  function entry(id = 'p', url = OUTER_URL, enabled = true): DeferredPlacementEntry {
    const node = referenceNode(id, id, url, true, [0, 0, 0]);
    setEnabled(node, enabled);
    scene.add(node);
    markDeferredPlacement(node, id);
    return collectDeferredPlacements(scene).find(e => e.node === node)!;
  }
  return { instancer, registry, refused, capped, missing, reresolved, entry, scene, decodes: fake.decodes };
}

describe('AssetReference.enabled field', () => {
  it('declares a boolean with default true in the schema', () => {
    expect(rvOdt.$defs.AssetReference.properties.enabled).toEqual({
      type: 'boolean', default: true,
      description: 'False: the reference is kept but its content is not built.',
    });
  });

  it.each([undefined, true, false])('reads and writes %s, writing only false', enabled => {
    const node = new Object3D();
    setAssetReference(node, { assetId: 'asset', enabled });
    expect(getAssetReference(node)?.enabled ?? true).toBe(enabled ?? true);
    const raw = node.userData.realvirtual.AssetReference;
    expect(Object.hasOwn(raw, 'enabled')).toBe(enabled === false);
    if (enabled === false) expect(raw.enabled).toBe(false);
  });

  it('does not interpret a malformed value as false', () => {
    const node = new Object3D();
    node.userData.realvirtual = { AssetReference: { assetId: 'asset', enabled: 'false' } };
    expect(getAssetReference(node)?.enabled ?? true).toBe(true);
  });

  it('preserves the switch through a reference copy without inventing other fields', () => {
    const node = new Object3D();
    const ref: AssetReference = {
      assetId: 'asset', providerId: 'provider', sourceId: 'source', path: 'asset.glb',
      sha256: 'hash', enabled: false, bounds: { min: [0, 0, 0], max: [1, 2, 3] },
    };
    setAssetReference(node, ref);
    const copy = node.clone();
    setAssetReference(copy, getAssetReference(copy)!);
    expect(getAssetReference(copy)).toEqual(ref);
  });
});

describe('disabled placement load and transaction target', () => {
  it('does not build, queue, count or report missing and keeps the reference node', async () => {
    const w = world();
    const entry = w.entry('p', OUTER_URL, false);
    const instantiate = vi.spyOn(w.registry, 'instantiate');
    const authored = JSON.stringify(entry.node.userData.realvirtual);
    expect(w.instancer.materializeDeferred([entry])).toBe(0);
    await w.instancer.whenMaterialized();
    expect(w.decodes).toEqual([]);
    expect(instantiate).not.toHaveBeenCalled();
    expect(w.instancer.progress).toEqual({ state: 'idle', total: 0, materialized: 0, pending: 0, missing: 0 });
    expect(entry.node.parent).not.toBeNull();
    expect(entry.node.children).toEqual([]);
    expect(getDeferredPlacement(entry.node)).toBeNull();
    expect(entry.node.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
    expect(JSON.stringify(entry.node.userData.realvirtual)).toBe(authored);
    expect(w.missing).not.toHaveBeenCalled();
    expect(w.refused).not.toHaveBeenCalled();
    expect(w.capped).not.toHaveBeenCalled();
  });

  it('keeps a disabled main-document reference registered and addressable', async () => {
    booted = await bootNestedViewer();
    const document = new Group(); document.name = 'Layout';
    const node = referenceNode('Conveyor_1', 'p', OUTER_URL, true, [0, 0, 0]);
    setEnabled(node, false); document.add(node);
    await booted.h.viewer.loadModel('layout.glb', { data: await objectToGlb(document) });
    await booted.h.viewer.whenSceneReady();
    const registry = booted.h.viewer.registry!;
    const retained = registry.getNodeByAddress('p');
    expect(retained).not.toBeNull();
    expect(retained!.children).toEqual([]);
    expect(retained!.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
    expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(booted.decodes).toEqual([]);
    expect(booted.added).toEqual([]);
    expect(booted.h.viewer.placements.progress.total).toBe(0);
  });

  it('uses the target assignment to enable a base-disabled occurrence without changing its extras', async () => {
    const w = world();
    const entry = w.entry('p', INNER_URL, false);
    const assignment = new Map([['p', true]]);
    w.instancer.setEnabledAssignments(assignment);
    assignment.set('p', false); // the instancer owns a snapshot of the transaction target
    expect(w.instancer.materializeDeferred([entry])).toBe(1);
    await w.instancer.whenMaterialized();
    expect(w.registry.instanceOf(entry.node)).not.toBeNull();
    expect(getAssetReference(entry.node)?.enabled).toBe(false);
    expect(entry.node.userData[RV_PLACEMENT_DISABLED_KEY]).toBeUndefined();
    w.instancer.setEnabledAssignments(null);
    expect(w.instancer.enabledOf(entry)).toBe(false);
  });

  it('uses complete occurrence chains for two copies sharing a nested NodeId', async () => {
    const w = world();
    const p = w.entry('p'); const q = w.entry('q');
    w.instancer.setEnabledAssignments(new Map([[`p/${CELL_REF_NODE_ID}`, false]]));
    expect(w.instancer.materializeDeferred([p, q])).toBe(2);
    await w.instancer.whenMaterialized();
    const off = p.node.getObjectByName('Cell_1')!;
    const on = q.node.getObjectByName('Cell_1')!;
    expect(off.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
    expect(w.registry.instanceOf(off)).toBeNull();
    expect(w.registry.instanceOf(on)).not.toBeNull();
    expect(w.instancer.progress).toMatchObject({ total: 3, materialized: 3, missing: 0, pending: 0 });
    expect(w.decodes.filter(url => url === INNER_URL)).toHaveLength(1);
  });

  it('does not call missing if the target turns off while URL resolution is pending', async () => {
    const w = world(); const p = w.entry('p', INNER_URL);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let fail!: (error: Error) => void;
    const resolving = new Promise<string>((_resolve, reject) => { fail = reject; });
    w.instancer.materializeDeferred([p], { resolveUrl: () => { entered(); return resolving; } });
    await started;
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    fail(new Error('Resolution failed after the occurrence was disabled'));
    await w.instancer.whenMaterialized();
    expect(w.missing).not.toHaveBeenCalled();
    expect(w.instancer.unresolvedCount).toBe(0);
    expect(w.instancer.progress).toMatchObject({ total: 0, pending: 0, missing: 0 });
    expect(w.decodes).toEqual([]);
    expect(p.node.children).toEqual([]);
  });

  it('applies base, outer overrides, then the target assignment before building a child', async () => {
    const w = world((scene, url) => {
      if (url === OUTER_URL) setEnabled(scene.getObjectByName('Cell_1')!, false);
    });
    const p = w.entry();
    setAssetOverrides(p.node, { byAddress: {
      [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: true } },
    } });
    w.instancer.setEnabledAssignments(new Map([[`p/${CELL_REF_NODE_ID}`, false]]));
    w.instancer.materializeDeferred([p]);
    await w.instancer.whenMaterialized();
    const child = p.node.getObjectByName('Cell_1')!;
    expect(getAssetReference(child)?.enabled ?? true).toBe(true); // outer patch applied by the one precedence path
    expect(child.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true); // transaction target wins
    expect(w.decodes).toEqual([OUTER_URL]);
    expect(w.instancer.progress.total).toBe(1);
    const baked = w.instancer.peekBaked(p.ref)!;
    expect(getAssetReference(baked.template.getObjectByName('Cell_1')!)?.enabled).toBe(false);
  });

  it('lets an outer override enable a base-disabled child without a variant layer', async () => {
    const w = world((scene, url) => {
      if (url === OUTER_URL) setEnabled(scene.getObjectByName('Cell_1')!, false);
    });
    const p = w.entry();
    setAssetOverrides(p.node, { byAddress: {
      [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: true } },
    } });
    w.instancer.materializeDeferred([p]); await w.instancer.whenMaterialized();
    expect(w.registry.instanceOf(p.node.getObjectByName('Cell_1')!)).not.toBeNull();
    expect(w.instancer.progress.total).toBe(2);
  });

  it('keeps everything below an outer-off reference off even when the child target is on', async () => {
    const w = world();
    const p = w.entry('p', OUTER_URL, false);
    w.instancer.setEnabledAssignments(new Map([[`p/${CELL_REF_NODE_ID}`, true]]));
    expect(w.instancer.materializeDeferred([p])).toBe(0);
    const child = referenceNode('Cell_1', CELL_REF_NODE_ID, INNER_URL, true, [0, 0, 0]);
    p.node.add(child);
    expect(w.instancer.enabledOf({ node: child, occurrence: `p/${CELL_REF_NODE_ID}` })).toBe(false);
    expect(w.decodes).toEqual([]);
  });
});

describe('switch before refusal and budgets', () => {
  it('creates no refused placeholder for a disabled cyclic reference', async () => {
    const w = world((scene, url) => {
      if (url === SELF_URL) setEnabled(scene.getObjectByName('Self_1')!, false);
    });
    const p = w.entry('p', SELF_URL);
    w.instancer.materializeDeferred([p]); await w.instancer.whenMaterialized();
    const child = p.node.getObjectByName('Self_1')!;
    expect(child.children).toEqual([]);
    expect(child.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
    expect(w.refused).not.toHaveBeenCalled();
    expect(w.missing).not.toHaveBeenCalled();
    expect(w.instancer.progress.total).toBe(1);
  });

  it('checks a disabled nested reference before cycle and depth checks or key resolution', () => {
    const w = world(); const parent = w.entry();
    const child = referenceNode('Child', 'b', OUTER_URL, false, [0, 0, 0]);
    setEnabled(child, false); parent.node.add(child);
    const keyOf = vi.fn(() => OUTER_URL);
    const result = collectNestedReferences({ ...parent, depth: MAX_REFERENCE_DEPTH, chain: [OUTER_URL] }, {
      parentKey: OUTER_URL, parentUrl: OUTER_URL, parentState: 'none', keyOf,
      enabledOf: entry => w.instancer.enabledOf(entry),
    });
    expect(result).toEqual({ entries: [], refused: [] });
    expect(keyOf).not.toHaveBeenCalled();
    expect(child.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
  });

  it('does not count disabled siblings against the per-load placement cap', async () => {
    const w = world((scene, url) => {
      if (url !== MANY_URL) return;
      for (let i = 1; i <= 5; i++) setEnabled(scene.getObjectByName(`Cell_${i}`)!, false);
    });
    w.instancer.maxPlacementsPerLoad = 2;
    const p = w.entry('p', MANY_URL);
    w.instancer.materializeDeferred([p]); await w.instancer.whenMaterialized();
    expect(w.instancer.progress).toMatchObject({ total: 2, materialized: 2, missing: 0, pending: 0 });
    expect(w.capped).not.toHaveBeenCalled();
    expect(w.registry.instanceOf(p.node.getObjectByName('Cell_6')!)).not.toBeNull();
  });

  it('skips disabled parametric children before the placement and vertex budgets', async () => {
    const w = world((scene, url) => {
      if (url !== OUTER_URL) return;
      const child = scene.getObjectByName('Cell_1')!;
      setEnabled(child, false);
      setAssetOverrides(child, { byAddress: { '#family': { ParametricComponent: { Values: { Size: 7 } } } } });
    });
    w.instancer.maxParametricTreePlacements = 0;
    w.instancer.maxParametricTreeVertices = 0;
    w.instancer.materializeDeferred([w.entry()]); await w.instancer.whenMaterialized();
    expect(w.refused).not.toHaveBeenCalled();
    expect(w.capped).not.toHaveBeenCalled();
    expect(w.instancer.progress.total).toBe(1);
    expect(w.decodes).toEqual([OUTER_URL]);
  });

  it('defers a disabled main-document cycle before composition refuses it', async () => {
    const document = new Group();
    const node = referenceNode('Self', 'p', SELF_URL, false, [0, 0, 0]);
    setEnabled(node, false); document.add(node);
    const resolve = vi.fn(async () => null);
    const result = await compose(document, {
      baseUrl: SELF_URL, resolve, deferReference: () => true,
    });
    expect(result.deferred).toHaveLength(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(node.children).toEqual([]);
    result.dispose();
  });

  it('never requeues a disabled unresolved occurrence when a library appears', async () => {
    const w = world();
    const listeners = new Set<() => void>();
    let sources: LibrarySource[] = [];
    const unregister = registerLibrarySourceProvider({
      id: 'library-projects', listSources: () => sources,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    });
    cleanups.push(unregister);
    const p = w.entry();
    setAssetReference(p.node, { assetId: 'asset', providerId: 'library-projects', sourceId: 'enabled-library' });
    p.ref = { catalogId: 'asset', providerId: 'library-projects', sourceId: 'enabled-library' };
    w.instancer.materializeDeferred([p]); await w.instancer.whenMaterialized();
    expect(w.instancer.unresolvedCount).toBe(1);
    expect(p.node.children.some(isMissingReferencePlaceholder)).toBe(true);
    w.missing.mockClear();
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    const resolveAsset = vi.fn(async () => ({ url: INNER_URL }));
    const sourceEntry: LibraryCatalogEntry = { id: 'asset', name: 'Asset', category: 'custom', glbUrl: INNER_URL, thumbnailUrl: '' };
    sources = [{
      id: 'enabled-library', label: 'Enabled test library', kind: 'project', writable: false, loaded: true,
      listEntries: () => [sourceEntry], getEntry: id => id === sourceEntry.id ? sourceEntry : null, resolveAsset,
    }];
    for (const listener of listeners) listener();
    await w.instancer.whenMaterialized();
    expect(w.instancer.unresolvedCount).toBe(0);
    expect(w.instancer.progress.total).toBe(0);
    expect(p.node.children).toEqual([]);
    expect(w.reresolved).not.toHaveBeenCalled();
    expect(w.missing).not.toHaveBeenCalled();
    expect(resolveAsset).not.toHaveBeenCalled();
    expect(w.decodes).toEqual([]);
  });

  it('keeps the loaded switch on source retry after an enabled-only stored edit', async () => {
    const w = world();
    const listeners = new Set<() => void>();
    let sources: LibrarySource[] = [];
    cleanups.push(registerLibrarySourceProvider({
      id: 'library-projects', listSources: () => sources,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    }));
    const entry = w.entry('p', INNER_URL);
    setAssetReference(entry.node, { assetId: 'asset', providerId: 'library-projects', sourceId: 'retry-library' });
    entry.ref = { catalogId: 'asset', providerId: 'library-projects', sourceId: 'retry-library' };
    w.instancer.materializeDeferred([entry]); await w.instancer.whenMaterialized();
    expect(w.instancer.unresolvedCount).toBe(1);
    const placeholder = entry.node.children.find(isMissingReferencePlaceholder)!;
    setEnabled(entry.node, false);
    // An unrelated source notification cannot adopt the stored switch or remove the hole.
    for (const listener of listeners) listener();
    expect(entry.node.children).toContain(placeholder);
    expect(w.instancer.unresolvedCount).toBe(1);
    expect(w.instancer.enabledOf(entry)).toBe(true);
    const sourceEntry: LibraryCatalogEntry = { id: 'asset', name: 'Asset', category: 'custom', glbUrl: INNER_URL, thumbnailUrl: '' };
    sources = [{
      id: 'retry-library', label: 'Retry library', kind: 'project', writable: false, loaded: true,
      listEntries: () => [sourceEntry], getEntry: id => id === sourceEntry.id ? sourceEntry : null,
      resolveAsset: async () => ({ url: INNER_URL }),
    }];
    for (const listener of listeners) listener();
    await w.instancer.whenMaterialized();
    expect(w.instancer.instanceOf(entry.node)).not.toBeNull();
    expect(w.instancer.progress).toMatchObject({ total: 1, materialized: 1, pending: 0, missing: 0 });
    expect(getAssetReference(entry.node)?.enabled).toBe(false);
  });

  it('adopts an explicit base edit before the first awaited switch', async () => {
    const w = world(), entry = w.entry('p', INNER_URL);
    w.instancer.materializeDeferred([entry]); await w.instancer.whenMaterialized();
    setEnabled(entry.node, false);
    expect(w.instancer.enabledOf(entry)).toBe(true);
    w.instancer.refreshEnabledBase(entry.node);
    expect(w.instancer.enabledOf(entry)).toBe(false);
    await w.instancer.disablePlacement(entry); await w.instancer.whenMaterialized();
    expect(w.instancer.instanceOf(entry.node)).toBeNull();
    expect(w.instancer.progress).toMatchObject({ total: 0, materialized: 0, pending: 0 });
    setEnabled(entry.node, true);
    w.instancer.refreshEnabledBase(entry.node);
    expect(w.instancer.enabledOf(entry)).toBe(true);
    await w.instancer.enablePlacement(entry); await w.instancer.whenMaterialized();
    expect(w.instancer.instanceOf(entry.node)).not.toBeNull();
    expect(w.instancer.progress).toMatchObject({ total: 1, materialized: 1, pending: 0 });
  });
});

describe('embedded provenance, discovery, orphans and cache', () => {
  it('names the embedded switch refusal and never reloads embedded content', async () => {
    const w = world(); const p = w.entry('p', INNER_URL, false);
    setAssetReference(p.node, { ...getAssetReference(p.node)!, embedded: true });
    const content = new Object3D(); p.node.add(content);
    expect(placementSwitchRefusal(p.node)).toBe('placement-embedded-not-switchable');
    expect(w.instancer.enabledOf(p)).toBe(true);
    expect(w.instancer.materializeDeferred([p])).toBe(0);
    await w.instancer.whenMaterialized();
    expect(p.node.children).toEqual([content]);
    expect(p.node.userData[RV_PLACEMENT_DISABLED_KEY]).toBeUndefined();
    expect(w.decodes).toEqual([]);
    expect(w.missing).not.toHaveBeenCalled();
  });

  it('does not discover a disabled LayoutObject by name or component payload', () => {
    const node = new Object3D(); node.name = 'Conveyor_2';
    node.userData.realvirtual = { LayoutObject: {}, Conveyor: {} };
    expect(sceneNodeMaterialFlows(node).length).toBeGreaterThan(0);
    node.userData[RV_PLACEMENT_DISABLED_KEY] = true;
    expect(sceneNodeMaterialFlows(node)).toEqual([]);
    expect(resolveNodeMaterialFlows(node, 'Conveyor')).toEqual([]);
    expect(extrasMaterialFlowTypes(node)).toEqual([]);
  });

  it('strips the runtime flag on export while keeping the authored false value', () => {
    const node = new Object3D(); setAssetReference(node, { assetId: 'asset', enabled: false });
    node.userData[RV_PLACEMENT_DISABLED_KEY] = true;
    sanitizeUserDataForExport(node);
    expect(node.userData[RV_PLACEMENT_DISABLED_KEY]).toBeUndefined();
    expect(getAssetReference(node)?.enabled).toBe(false);
  });

  it.each(['compose', 'flatten', 'export'])('preserves false and strips the runtime flag through a %s round trip', async route => {
    const document = new Group(); document.name = 'Layout';
    const node = referenceNode('DisabledReference', 'p', 'inner.glb', true, [0, 0, 0]);
    setEnabled(node, false);
    node.userData[RV_PLACEMENT_DISABLED_KEY] = true;
    document.add(node);
    const bytes = await objectToGlb(makeInner());
    const composed = route === 'export' ? null : await compose(document, {
      baseUrl: 'layout.glb',
      resolve: async () => ({ bytes, url: 'inner.glb', sha256: 'inner-hash', signatureState: 'none', signaturePresent: false }),
      ...(route === 'compose' ? { deferReference: () => true } : {}),
    });
    try {
      if (route === 'compose') expect(composed!.deferred).toHaveLength(1);
      if (route === 'flatten') {
        expect(composed!.frames).toHaveLength(1);
        expect(markReferencesEmbedded(composed!.frames).embedded).toHaveLength(1);
      }
      const saved = await exportAssetGlb(document);
      const loaded = (await new GLTFLoader().parseAsync(saved, '')).scene;
      const reference = loaded.getObjectByName('DisabledReference')!;
      expect(getAssetReference(reference)?.enabled).toBe(false);
      loaded.traverse(current => { expect(current.userData[RV_PLACEMENT_DISABLED_KEY]).toBeUndefined(); });
      if (route === 'flatten') {
        expect(getAssetReference(reference)?.embedded).toBe(true);
        expect(unflattenReferences(loaded).restored).toHaveLength(1);
        expect(getAssetReference(reference)?.enabled).toBe(false);
        expect(getAssetReference(reference)?.embedded).toBeUndefined();
      }
      expect(node.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
      expect(getAssetReference(node)?.enabled).toBe(false);
    } finally { composed?.dispose(); }
  });

  it('preserves a stored false when planner save replaces the reference source fields', async () => {
    const document = new Group(); document.name = 'Layout';
    const reference = referenceNode('P', 'p', INNER_URL, true, [0, 0, 0]);
    setEnabled(reference, false); document.add(reference);
    const source = await objectToGlb(document);
    const edits = materialise([]);
    edits.placements.push({
      id: 'p', catalogId: 'asset', glbUrl: 'asset.glb', label: 'P',
      position: [1, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
    });
    const saved = await bakeIntoGlb(source, edits, { locate: () => null });
    const references = jsonNodes(saved.glb).flatMap(node => {
      const rv = (node.extras as { realvirtual?: Record<string, unknown> } | undefined)?.realvirtual;
      return rv?.AssetReference ? [rv.AssetReference] : [];
    });
    expect(references).toHaveLength(1);
    expect(references[0]).toMatchObject({ assetId: 'asset', enabled: false });
  });

  it('does not report overrides routed into a disabled occurrence as orphaned', async () => {
    const w = world(); const p = w.entry();
    const overrides = { byAddress: {
      [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: false } },
      [`${CELL_REF_NODE_ID}#nid-slide`]: { Drive: { TargetSpeed: 123 } },
    } };
    setAssetOverrides(p.node, overrides);
    const authored = JSON.stringify(p.node.userData.realvirtual.AssetOverrides);
    w.instancer.materializeDeferred([p]); await w.instancer.whenMaterialized();
    expect(w.instancer.routedOverrideCount).toBe(0);
    expect(getProblems().filter(p => p.code === 'override-orphaned')).toEqual([]);
    expect(JSON.stringify(p.node.userData.realvirtual.AssetOverrides)).toBe(authored);
    expect(w.decodes).toEqual([OUTER_URL]);
  });

  it('keeps the placement-disabled orphan reason silent while real missing targets still report', () => {
    const w = world();
    const routed = {
      sourceOcc: 'p', depth: 0, overrides: { byAddress: { '#x': { Drive: { TargetSpeed: 123 } } } },
      source: { nodePath: 'Layout/P', label: 'P', assetId: 'asset', occurrence: 'p', addressing: 'address' as const, key: 'b#x' },
    };
    w.instancer._routed.set('p/b', [routed]);
    w.instancer._flushRouted('p/b', 'placement-disabled');
    expect(w.instancer.routedOverrideCount).toBe(0);
    expect(getProblems().filter(p => p.code === 'override-orphaned')).toEqual([]);
    w.instancer._routed.set('p/b', [routed]);
    w.instancer._flushRouted('p/b', 'placement-missing');
    expect(w.instancer.routedOverrideCount).toBe(0);
    expect(getProblems().filter(p => p.code === 'override-orphaned')).toHaveLength(1);
  });

  it('does not put the switch state in an asset cache or bake key', async () => {
    const w = world(); const p = w.entry('p', INNER_URL);
    const key = w.instancer.keyOf(p.ref, null);
    const bake = await w.instancer.resolveBaked(p.ref);
    const switchedBake = await w.instancer.resolveBaked(p.ref, { overrides: {
      byAddress: { '#reference': { AssetReference: { enabled: false } } },
    } });
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    setEnabled(p.node, false);
    expect(w.instancer.keyOf(p.ref, null)).toBe(key);
    expect(switchedBake).toBe(bake);
    expect(await w.instancer.resolveBaked(p.ref)).toBe(bake);
    expect(w.decodes).toEqual([INNER_URL]);
    expect(w.instancer.getBakeStats().assets).toBe(1);
  });
});

/** Deferred gates expose every scheduling boundary without wall-clock waits. */
function gate<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function occurrenceEntry(node: Object3D, occurrence: string, url = INNER_URL): DeferredPlacementEntry {
  return { node, occurrence, id: occurrence, label: node.name, ref: { catalogId: getAssetReference(node)!.assetId, glbUrl: url } };
}

async function lifecycleWorld(
  change?: (asset: Group, url: string) => void, enabled = true, url = INNER_URL, copies = 1,
  authorReference?: (reference: Object3D) => void, authorDocument?: (document: Group) => void,
) {
  booted = await bootNestedViewer();
  const viewer = booted.h.viewer;
  const fake = makeFakeLoader();
  const loader = {
    loadAsync: async (assetUrl: string) => {
      const result = await fake.loader.loadAsync(assetUrl);
      change?.(result.scene, assetUrl);
      return result;
    },
  } as unknown as GLTFLoader;
  viewer.placements.setModelCache(new ModelCache(loader, {
    uber: () => viewer.placementUberMaterial,
    isWebGPU: () => viewer.isWebGPU,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
    ensureComponentTypes: types => viewer.features.ensureForComponentTypes(types),
  }));
  const document = new Group(); document.name = 'Layout';
  const reference = referenceNode('Machine_1', 'p', url, true, [0, 0, 0]);
  setEnabled(reference, enabled);
  authorReference?.(reference);
  document.add(reference);
  if (copies === 2) document.add(referenceNode('Machine_2', 'q', url, true, [5, 0, 0]));
  authorDocument?.(document);
  await viewer.loadModel('layout.glb', { data: await objectToGlb(document) });
  await viewer.whenSceneReady();
  const node = viewer.registry!.getNodeByAddress('p')!;
  return { viewer, entry: occurrenceEntry(node, 'p', url), decodes: fake.decodes, events: booted };
}

describe('awaitable placement enable/disable lifecycle', () => {
  it('preserves carried root extras and their ownership stamp on ordinary release', async () => {
    const { viewer, entry } = await lifecycleWorld(asset => {
      asset.userData.realvirtual = { ...asset.userData.realvirtual, PlacementSwitchProbe: { Value: 17 } };
    });
    const extras = entry.node.userData.realvirtual.PlacementSwitchProbe;
    const carried = [...carriedRootKeysOf(entry.node)];
    expect(carried).toContain('PlacementSwitchProbe');
    expect(viewer.placements.release(entry.node)).toBe(true);
    expect(entry.node.userData.realvirtual.PlacementSwitchProbe).toBe(extras);
    expect(carriedRootKeysOf(entry.node)).toEqual(carried);
  });

  it('restores document-authored reference-root LogicSteps to fresh disabled load state through three toggles', async () => {
    const author = (root: Object3D) => {
      root.userData.realvirtual.LogicStep_Delay = { Duration: 100 };
    };
    const fresh = await lifecycleWorld(undefined, false, INNER_URL, 1, author);
    const logic = (viewer: typeof fresh.viewer, root: Object3D) => ({
      roots: viewer.logicEngine?.roots.filter(step => step.name === root.name).map(step => ({
        name: step.name, path: step.hierarchyPath, type: step.constructor.name,
      })) ?? [],
      steps: [...(viewer.logicEngine?.stepByPath ?? [])].filter(([path]) => path === viewer.registry!.getPathForNode(root))
        .map(([path, step]) => [path, step.constructor.name]),
    });
    const disabled = logic(fresh.viewer, fresh.entry.node);
    expect(disabled.roots).toHaveLength(1); expect(disabled.steps).toHaveLength(1);
    booted!.h.dispose(); booted = null;
    const { viewer, entry } = await lifecycleWorld(undefined, true, INNER_URL, 1, author);
    for (let cycle = 0; cycle < 3; cycle++) {
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      await viewer.placements.disablePlacement(entry);
      expect(logic(viewer, entry.node)).toEqual(disabled);
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      await viewer.placements.enablePlacement(entry);
      expect(logic(viewer, entry.node).roots).toHaveLength(1);
      expect(logic(viewer, entry.node).steps).toHaveLength(1);
    }
  });

  it('keeps document-authored root LogicSteps gated when a disabled reference is reconstructed', async () => {
    const { viewer, entry } = await lifecycleWorld(undefined, true, INNER_URL, 1, root => {
      root.userData.realvirtual.LogicStep_Delay = { Duration: 100 };
    });
    viewer.logicRunState = 'gated';
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(viewer.logicEngine!.roots.filter(step => step.name === entry.node.name)).toEqual([]);
    expect(viewer.logicEngine!.stepByPath.has(viewer.registry!.getPathForNode(entry.node)!)).toBe(false);
  });

  it('keeps a reconstructed nested reference root behind its containing asset trust gate', async () => {
    const { viewer, entry } = await lifecycleWorld((asset, url) => {
      if (url === OUTER_URL) asset.getObjectByName('Cell_1')!.userData.realvirtual.LogicStep_Delay = { Duration: 100 };
    }, true, OUTER_URL);
    const root = entry.node.getObjectByName('Cell_1')!;
    const path = viewer.registry!.getPathForNode(root)!;
    expect(viewer.logicEngine!.stepByPath.has(path)).toBe(true);
    // An unsigned containing asset is held in a signed document, even while
    // the main document's own logic is allowed. Use the production trust rule.
    vi.spyOn(viewer, 'getSignatureState').mockReturnValue('valid');
    const held = vi.spyOn(viewer, 'holdPlacementLogic');
    const occurrence = `p/${CELL_REF_NODE_ID}`;
    viewer.placements.setEnabledAssignments(new Map([[occurrence, false]]));
    await viewer.placements.disablePlacement(occurrenceEntry(root, occurrence));
    expect(viewer.logicRunState).toBe('active');
    expect(viewer.logicEngine!.stepByPath.has(path)).toBe(false);
    expect(held).toHaveBeenCalledWith(expect.anything(), root);
  });

  it('matches fresh disabled root-generated signal names and bindings through three cycles and fresh enabled names after re-enable', async () => {
    const author = (root: Object3D) => {
      root.userData.realvirtual.Drive = { Direction: 'LinearX' };
      root.userData.realvirtual.DynamicAxis = {};
    };
    const fresh = await lifecycleWorld(undefined, false, INNER_URL, 1, author);
    const signals = (viewer: typeof fresh.viewer, root: Object3D) => {
      const path = viewer.registry!.getPathForNode(root)!;
      const axis = viewer.registry!.getByPath<RVDynamicAxis>('DynamicAxis', path)!;
      expect(axis.signals).not.toBeNull();
      for (const handle of Object.values(axis.signals!)) {
        expect(viewer.signalStore!.exactNameForPath(handle.path)).toBe(handle.name);
        expect(viewer.registry!.getNode(handle.path)).toBe(handle.node);
      }
      // Includes generated-node path -> name bindings, not only channel labels.
      return [...viewer.signalStore!.getAllPaths()].filter(([signalPath]) => signalPath.startsWith(`${path}/Signals/`))
        .sort(([a], [b]) => a.localeCompare(b));
    };
    const disabled = signals(fresh.viewer, fresh.entry.node);
    expect(disabled).toHaveLength(4);
    expect(disabled.every(([, name]) => name.startsWith('Machine_1.'))).toBe(true);
    booted!.h.dispose(); booted = null;
    const { viewer, entry } = await lifecycleWorld(undefined, true, INNER_URL, 1, author);
    const enabled = signals(viewer, entry.node);
    for (let cycle = 0; cycle < 3; cycle++) {
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      await viewer.placements.disablePlacement(entry);
      expect(signals(viewer, entry.node)).toEqual(disabled);
      expect(getDeferredPlacement(entry.node)).toBeNull();
      expect(entry.node.userData._rvPlacementPending).toBeUndefined();
      expect(viewer.placements.state).toBe('idle');
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      await viewer.placements.enablePlacement(entry);
      expect(signals(viewer, entry.node)).toEqual(enabled);
    }
  });

  it('switches socket-owned tools before their robot and suppresses counter-snap problems while disabled', async () => {
    const occurrence = `p/${CELL_REF_NODE_ID}`;
    const { viewer, entry, decodes, events } = await lifecycleWorld((asset, url) => {
      if (url === OUTER_URL) {
        const socket = asset.getObjectByName('Cell_1')!;
        socket.name = 'Snap-ZP-robotflange';
        socket.userData.realvirtual.AssetSocket = {};
        delete socket.userData.realvirtual.PlacementMeta;
        delete socket.userData.realvirtual.AssetReference;
      } else if (url === INNER_URL) {
        const mate = new Object3D(); mate.name = 'Snap-ZP-robotflange';
        // A real seating diagnostic must appear only when this tool is built.
        mate.position.x = 0.0002;
        asset.add(mate);
      }
    }, true, OUTER_URL, 1, reference => setAssetOverrides(reference, { byAddress: {
      [`#${CELL_REF_NODE_ID}`]: { AssetReference: { assetId: 'socket-tool', path: INNER_URL, enabled: false } },
    } }));
    const registry = viewer.registry!;
    const socket = registry.getNodeByAddress(CELL_REF_NODE_ID, 'p')!;
    const tool = occurrenceEntry(socket, occurrence);
    const seatingProblems = () => getProblems().filter(p => p.code === 'socket-counter-snap-offset');
    expect(socket.userData.realvirtual.AssetSocket).toEqual({});
    expect(socket.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
    expect(socket.children).toEqual([]);
    expect(decodes).toEqual([OUTER_URL]);
    expect(seatingProblems()).toEqual([]);
    expect(getProblems().filter(p => /missing-reference|reference-refused/.test(p.code))).toEqual([]);
    viewer.placements.setEnabledAssignments(new Map([[occurrence, true]]));
    await viewer.placements.enablePlacement(tool);
    expect(viewer.placements.instanceOf(socket)).not.toBeNull();
    expect(seatingProblems()).toHaveLength(1);
    const baked = viewer.placements.instanceOf(socket)!.baked;
    viewer.placements.setEnabledAssignments(new Map([[occurrence, false]]));
    await viewer.placements.disablePlacement(tool);
    expect(seatingProblems()).toEqual([]);
    expect(registry.getNodeByAddress(CELL_REF_NODE_ID, 'p')).toBe(socket);
    expect(socket.children).toEqual([]);
    viewer.placements.setEnabledAssignments(new Map([[occurrence, true]]));
    await viewer.placements.enablePlacement(tool);
    expect(viewer.placements.instanceOf(socket)!.baked).toBe(baked);
    const removed = events.removed.length;
    viewer.placements.setEnabledAssignments(new Map([['p', false], [occurrence, true]]));
    await viewer.placements.disablePlacement(entry);
    expect(events.removed.slice(removed)).toEqual([socket, entry.node]);
    expect(viewer.placements.instanceOf(socket)).toBeNull();
    expect(entry.node.children).toEqual([]);
    expect(seatingProblems()).toEqual([]);
    expect(viewer.placements.progress).toMatchObject({ total: 0, materialized: 0, pending: 0, missing: 0 });
    viewer.placements.setEnabledAssignments(new Map([['p', true], [occurrence, true]]));
    await viewer.placements.enablePlacement(entry);
    const restored = registry.getNodeByAddress(CELL_REF_NODE_ID, 'p')!;
    expect(viewer.placements.instanceOf(restored)!.baked).toBe(baked);
    expect(seatingProblems()).toHaveLength(1);
    expect(decodes).toEqual([OUTER_URL, INNER_URL]);
    expect(viewer.placements.progress).toMatchObject({ total: 2, materialized: 2, pending: 0, missing: 0 });
    // Socket reconciliation and the switch must release the same occurrence count once.
    setAssetOverrides(entry.node, { byAddress: { [`#${CELL_REF_NODE_ID}`]: { AssetReference: {} } } });
    await viewer.placements.reconcile(entry.node);
    expect(viewer.placements.instanceOf(restored)).toBeNull();
    expect(seatingProblems()).toEqual([]);
    expect(viewer.placements.progress).toMatchObject({ total: 1, materialized: 1 });
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(viewer.placements.progress).toMatchObject({ total: 0, materialized: 0 });
    expect(registry.getNodeByAddress('p')).toBe(entry.node);
    expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('switches an unsaved live drop through the planner instancer API without inventing an AssetReference', async () => {
    const { viewer } = await lifecycleWorld(undefined, false);
    const ref = { catalogId: 'cat:live', glbUrl: INNER_URL };
    const baked = await viewer.placements.resolveBaked(ref);
    const node = viewer.placements.createRoot(baked);
    const instance = viewer.placements.materialize(node, baked, { id: 'live', label: 'Live', catalogId: ref.catalogId });
    viewer.currentModelRoot!.add(node);
    adoptPlacementIdentity(node, 'live');
    const entry: DeferredPlacementEntry = { node, id: 'live', occurrence: 'live', label: node.name, ref };
    registerMaterializedPlacement(viewer, entry, instance);
    expect(getAssetReference(node)).toBeNull();
    expect(viewer.placements.enabledOf(entry)).toBe(true);
    expect(viewer.registry!.getNodeByAddress('live')).toBe(node);
    viewer.placements.setEnabledAssignments(new Map([['live', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(viewer.placements.instanceOf(node)).toBeNull();
    expect(node.children).toEqual([]);
    expect(viewer.registry!.getNodeByAddress('live')).toBe(node);
    expect(node.parent).toBe(viewer.currentModelRoot);
    expect(getAssetReference(node)).toBeNull();
    viewer.placements.setEnabledAssignments(new Map([['live', true]]));
    await viewer.placements.enablePlacement(entry);
    expect(viewer.placements.instanceOf(node)).not.toBeNull();
    expect(node.getObjectByName('Slide')).toBeTruthy();
    expect(viewer.registry!.getNodeByAddress('live')).toBe(node);
    expect(getAssetReference(node)).toBeNull();
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('walks live and authored occurrence ancestors through plain intermediate nodes', async () => {
    const w = world();
    const ref = { catalogId: 'cat:live', glbUrl: INNER_URL };
    const baked = await w.instancer.resolveBaked(ref);
    const live = w.instancer.createRoot(baked);
    w.scene.add(live);
    w.instancer.materialize(live, baked, { id: 'p', label: 'Live', catalogId: ref.catalogId });
    const plain = new Object3D(); live.add(plain);
    const authored = referenceNode('Authored', 'b', INNER_URL, false, [0, 0, 0]); plain.add(authored);
    const plainInner = new Object3D(); authored.add(plainInner);
    const child = new Object3D(); plainInner.add(child);
    const entry: DeferredPlacementEntry = { node: child, id: 'p/b/c', occurrence: 'p/b/c', label: 'Child', ref };
    w.instancer.setEnabledAssignments(new Map([['p/b/c', true], ['p/b', true], ['p', false]]));
    expect(w.instancer.enabledOf(entry)).toBe(false);
    w.instancer.setEnabledAssignments(new Map([['p/b/c', true], ['p/b', false], ['p', true]]));
    expect(w.instancer.enabledOf(entry)).toBe(false);
    w.instancer.setEnabledAssignments(new Map([['p/b/c', true], ['p/b', true], ['p', true]]));
    expect(w.instancer.enabledOf(entry)).toBe(true);
  });

  it('keeps a seeded reference addressable after rename and inside its removal listener', async () => {
    booted = await bootNestedViewer();
    const viewer = booted.h.viewer;
    const document = new Group(); document.name = 'Layout';
    const source = referenceNode('OriginalReference', 'p', INNER_URL, true, [0, 0, 0]);
    delete source.userData.realvirtual.NodeId;
    document.add(source);
    await viewer.loadModel('layout.glb', { data: await objectToGlb(document) });
    await viewer.whenSceneReady();
    const node = viewer.currentModelRoot!.getObjectByName('OriginalReference')!;
    const id = identityIdOf(node)!;
    expect(getNodeId(node)).toBeNull();
    expect(seededNodeIdOf(node)).toBe(id);
    expect(viewer.registry!.getNodeByAddress(id)).toBe(node);
    node.name = 'RenamedReference';
    const removed = vi.fn((data: unknown) => {
      if ((data as { root: Object3D }).root === node) expect(viewer.registry!.getNodeByAddress(id)).toBe(node);
    });
    viewer.on('layout-content-removed', removed);
    const entry = occurrenceEntry(node, id);
    viewer.placements.setEnabledAssignments(new Map([[id, false]]));
    await viewer.placements.disablePlacement(entry);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(node.name).toBe('RenamedReference');
    expect(identityIdOf(node)).toBe(id);
    expect(getNodeId(node)).toBeNull();
    expect(viewer.registry!.getNodeByAddress(id)).toBe(node);
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    viewer.placements.setEnabledAssignments(new Map([[id, true]]));
    await viewer.placements.enablePlacement(entry);
    expect(viewer.registry!.getNodeByAddress(id)).toBe(node);
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('keeps the reference node registered and addressable after off and on, with the id index equal to the scene', async () => {
    const { viewer, entry } = await lifecycleWorld();
    const registry = viewer.registry!;
    const rootPath = registry.getPathForNode(entry.node)!;
    const oldSlide = registry.getNodeByAddress('nid-slide', 'p')!;
    expect(oldSlide).not.toBeNull();
    const authored = JSON.stringify(entry.node.userData.realvirtual.AssetReference);
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(registry.getNodeByAddress('p')).toBe(entry.node);
    expect(registry.getNode(rootPath)).toBe(entry.node);
    expect(registry.getNodeByAddress('nid-slide', 'p')).toBeNull();
    expect(registry.getPathForNode(oldSlide)).toBeNull();
    expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(entry.node.children).toEqual([]);
    expect(entry.node.userData[RV_PLACEMENT_DISABLED_KEY]).toBe(true);
    viewer.placements.setEnabledAssignments(new Map([['p', true]]));
    await viewer.placements.enablePlacement(entry);
    expect(registry.getNodeByAddress('p')).toBe(entry.node);
    expect(registry.getNodeByAddress('nid-slide', 'p')).not.toBe(oldSlide);
    expect(registry.getNodeByAddress('nid-slide', 'p')).not.toBeNull();
    expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(JSON.stringify(entry.node.userData.realvirtual.AssetReference)).toBe(authored);
  });

  it('removes content from the registry, signals, drives, sensors, transport and groups', async () => {
    const { viewer, entry } = await lifecycleWorld(asset => {
      const slide = asset.getObjectByName('Slide')!;
      slide.userData.realvirtual.Group = { GroupName: 'SwitchContent' };
      const signal = new Object3D(); signal.name = 'SwitchSignal';
      signal.userData.realvirtual = { PLCOutputBool: { Name: 'SwitchSignal', Status: { Value: true } } };
      const sensor = new Group(); sensor.name = 'SwitchSensor';
      sensor.userData.realvirtual = { Sensor: { UseRaycast: false } };
      const surface = new Group(); surface.name = 'SwitchSurface';
      surface.userData.realvirtual = { TransportSurface: { Speed: 100 } };
      sensor.add(new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshStandardMaterial()));
      surface.add(new Mesh(new BoxGeometry(1, 0.1, 1), new MeshStandardMaterial()));
      asset.add(signal, sensor, surface);
    });
    const tm = viewer.transportManager!;
    const store = viewer.signalStore!;
    const signalPath = viewer.registry!.getPathForNode(entry.node.getObjectByName('SwitchSignal')!)!;
    const signalName = store.exactNameForPath(signalPath)!;
    expect(signalName).toBeDefined();
    expect(store.registeredPaths(signalName)).toContain(signalPath);
    // Viewer-wide managers (drop detection) register their own signals; they outlive
    // this placement. Capture their mappings separately from every alias of the
    // placement's signal: none of them lives below the placement.
    const unrelatedPaths = new Map([...store.getAllPaths()].filter(([, name]) => name !== signalName));
    const placementPath = viewer.registry!.getPathForNode(entry.node)!;
    expect(placementPath).toBeTruthy();
    for (const path of unrelatedPaths.keys()) expect(path.startsWith(`${placementPath}/`), path).toBe(false);
    expect(viewer.registry!.getAll('Drive')).toHaveLength(1);
    expect(viewer.registry!.getAll('Sensor')).toHaveLength(1);
    expect(viewer.drives).toHaveLength(1);
    expect(tm.sensors).toHaveLength(1);
    expect(tm.surfaces).toHaveLength(1);
    expect(viewer.groups!.getAll().some(group => group.name === 'SwitchContent' && group.nodes.length > 0)).toBe(true);
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(viewer.registry!.getAll('Drive')).toEqual([]);
    expect(viewer.registry!.getAll('Sensor')).toEqual([]);
    expect(viewer.drives).toEqual([]);
    expect(store.getAllPaths()).toEqual(unrelatedPaths);
    expect(store.get(signalName)).toBeUndefined();
    expect(tm.sensors).toEqual([]);
    expect(tm.surfaces).toEqual([]);
    expect(tm.sources).toEqual([]);
    expect(tm.sinks).toEqual([]);
    expect(tm.grips).toEqual([]);
    expect(tm.gripTargets).toEqual([]);
    expect(viewer.groups!.getAll().flatMap(group => group.nodes)).toEqual([]);
  });

  it('removes root components transferred from the asset and restores fresh instances on enable', async () => {
    const { viewer, entry } = await lifecycleWorld(asset => {
      asset.userData.realvirtual = { ...asset.userData.realvirtual, PlacementSwitchProbe: { Value: 17 } };
    });
    const path = viewer.registry!.getPathForNode(entry.node)!;
    const component = () => new Map(viewer.registry!.getComponentsAt(path)).get('PlacementSwitchProbe');
    const before = component();
    expect(before).toBeTruthy();
    const probe = probes.find(p => p.node === entry.node)!;
    expect(probe).toBeTruthy();
    expect(probe.Value).toBe(17);
    expect(entry.node.userData.realvirtual.PlacementSwitchProbe).toEqual({ Value: 17 });
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(probe.dispose).toHaveBeenCalledTimes(1);
    expect(component()).toBeUndefined();
    expect(entry.node.userData.realvirtual.PlacementSwitchProbe).toBeUndefined();
    viewer.placements.setEnabledAssignments(new Map([['p', true]]));
    await viewer.placements.enablePlacement(entry);
    const after = component();
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    expect(probes.find(p => p.node === entry.node && p !== probe)!.Value).toBe(17);
    expect(entry.node.userData.realvirtual.PlacementSwitchProbe).toEqual({ Value: 17 });
  });

  it('keeps exactly one fresh handle per carried component through three toggles without touching a shared placement', async () => {
    const { viewer, entry } = await lifecycleWorld(asset => {
      asset.userData.realvirtual = {
        ...asset.userData.realvirtual, PlacementSwitchProbe: { Value: 17 }, PlacementSwitchOtherProbe: { Value: 29 },
      };
    }, true, INNER_URL, 2);
    const other = viewer.registry!.getNodeByAddress('q')!;
    const otherInstance = viewer.placements.instanceOf(other);
    const otherHandles = [...getComponentInstances(other)];
    expect(otherHandles).toHaveLength(2);
    const baked = viewer.placements.instanceOf(entry.node)!.baked;
    expect(otherInstance!.baked).toBe(baked);
    for (let toggle = 0; toggle < 3; toggle++) {
      const oldHandles = [...getComponentInstances(entry.node)];
      expect(oldHandles).toHaveLength(2);
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      await viewer.placements.disablePlacement(entry);
      expect(getComponentInstances(entry.node)).toEqual([]);
      expect(entry.node.userData._rvComponentInstance).toBeUndefined();
      for (const handle of oldHandles) expect((handle as typeof probes[number]).dispose).toHaveBeenCalledTimes(1);
      expect(getComponentInstances(other)).toEqual(otherHandles);
      expect(viewer.placements.instanceOf(other)).toBe(otherInstance);
      for (const handle of otherHandles) expect((handle as typeof probes[number]).dispose).not.toHaveBeenCalled();
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      await viewer.placements.enablePlacement(entry);
      const fresh = [...getComponentInstances(entry.node)];
      const registered = [...viewer.registry!.getComponentsAt(viewer.registry!.getPathForNode(entry.node)!)];
      expect(fresh).toHaveLength(2);
      expect(fresh).toEqual(registered.map(([, component]) => component));
      expect(entry.node.userData._rvComponentInstance).toBe(fresh[0]);
      for (const handle of fresh) expect(oldHandles).not.toContain(handle);
      expect(fresh.map(handle => (handle as typeof probes[number]).Value).sort()).toEqual([17, 29]);
      expect(viewer.placements.instanceOf(entry.node)!.baked).toBe(baked);
      expect(getComponentInstances(other)).toEqual(otherHandles);
    }
  });

  it('recreates the authored root from fresh-load extras while preserving document-wins values through three toggles', async () => {
    // Changed: capture enabled:false load state; every off/on replaces authored
    // instances, while carried extras still use the bake registry ownership record.
    const { viewer, entry } = await lifecycleWorld(asset => {
      asset.userData.realvirtual = {
        ...asset.userData.realvirtual, PlacementSwitchProbe: { Value: 17 }, PlacementSwitchOtherProbe: { Value: 29 },
      };
    }, false, INNER_URL, 1, reference => {
      reference.userData.realvirtual.PlacementSwitchOtherProbe = { Value: 91 };
      reference.userData.realvirtual.LayoutObject = { Label: 'AuthoredReference', Visible: false };
    });
    const registry = viewer.registry!;
    const root = entry.node;
    const path = registry.getPathForNode(root)!;
    const component = (type: string) => registry.getByPath<typeof probes[number]>(type, path);
    const authoredExtras = root.userData.realvirtual.PlacementSwitchOtherProbe;
    const disabledLayoutObject = { ...root.userData.realvirtual.LayoutObject };
    let previous = component('PlacementSwitchOtherProbe')!;
    const disabledValue = previous.Value;
    const disabledScope = previous.init.mock.calls[0][0].root;
    expect(disabledScope).toBe(viewer.currentModelRoot);
    expect(getComponentInstances(root)).toEqual([previous]);
    for (let toggle = 0; toggle < 3; toggle++) {
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      expect(await viewer.placements.enablePlacement(entry)).toEqual([root]);
      const authored = component('PlacementSwitchOtherProbe')!;
      const carried = component('PlacementSwitchProbe')!;
      expect(authored).not.toBe(previous);
      expect(previous.dispose).toHaveBeenCalledTimes(1);
      expect(authored.Value).toBe(91);
      expect(authored.init).toHaveBeenCalledTimes(1);
      expect(carried.Value).toBe(17);
      expect(getComponentInstances(root)).toEqual(expect.arrayContaining([authored, carried]));
      expect(getComponentInstances(root)).toHaveLength(2);
      expect(registry.getComponentsAt(path)).toHaveLength(2);
      expect(carriedRootKeysOf(root)).toContain('PlacementSwitchProbe');
      expect(carriedRootKeysOf(root)).not.toContain('PlacementSwitchOtherProbe');
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      expect(await viewer.placements.disablePlacement(entry)).toEqual([root]);
      previous = component('PlacementSwitchOtherProbe')!;
      expect(previous).not.toBe(authored);
      expect(previous.Value).toBe(disabledValue);
      expect(previous.init.mock.calls[0][0].root).toBe(disabledScope);
      expect(registry.enclosingScope(root).root).toBe(disabledScope);
      expect(previous.init).toHaveBeenCalledTimes(1);
      expect(authored.dispose).toHaveBeenCalledTimes(1);
      expect(carried.dispose).toHaveBeenCalledTimes(1);
      expect(component('PlacementSwitchProbe')).toBeNull();
      expect(root.userData.realvirtual.PlacementSwitchProbe).toBeUndefined();
      expect(root.userData.realvirtual.PlacementSwitchOtherProbe).toBe(authoredExtras);
      expect(root.userData.realvirtual.LayoutObject).toEqual(disabledLayoutObject);
      expect(root.children).toEqual([]);
      expect(getComponentInstances(root)).toEqual([previous]);
      expect(root.userData._rvComponentInstance).toBe(previous);
      expect(registry.getComponentsAt(path)).toEqual([['PlacementSwitchOtherProbe', previous]]);
      expect(registry.getNodeByAddress('p')).toBe(root);
      expect(registry.getNode(path)).toBe(root);
      expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    }
  });

  it('rebuilds authored group membership and path aliases from extras through three toggles', async () => {
    // Changed: groups are rebuilt, and init-derived aliases are registered again.
    // Arbitrary runtime aliases have no fresh-load counterpart and leave at teardown.
    const { viewer, entry } = await lifecycleWorld(asset => {
      asset.getObjectByName('Slide')!.userData.realvirtual.Group = { GroupName: 'ReferenceGroup' };
    }, false, INNER_URL, 1, reference => {
      reference.userData.realvirtual.Group = { GroupName: 'ReferenceGroup' };
    });
    const registry = viewer.registry!;
    const root = entry.node;
    const path = registry.getPathForNode(root)!;
    const rootGroup = root.userData.realvirtual.Group;
    const members = () => viewer.groups!.getAll().find(group => group.name === 'ReferenceGroup')!.nodes;
    const disabledMembers = [...members()];
    expect(disabledMembers).toEqual([root]);
    // This is the original-name stamp that normal init reads too.
    Object.defineProperty(root.userData, '_rvOrigName', { value: 'OriginalReference', configurable: true });
    const authoredAlias = path.slice(0, path.lastIndexOf('/') + 1) + 'OriginalReference';
    let memberCount: number | undefined;
    let previousMembers: Object3D[] = [];
    for (let toggle = 0; toggle < 3; toggle++) {
      viewer.placements.setEnabledAssignments(new Map([['p', true]]));
      await viewer.placements.enablePlacement(entry);
      const liveMembers = [...members()];
      expect(liveMembers).toContain(root);
      expect(liveMembers.some(node => node !== root)).toBe(true);
      expect(new Set(liveMembers).size).toBe(liveMembers.length);
      if (memberCount !== undefined) expect(liveMembers).toHaveLength(memberCount); else memberCount = liveMembers.length;
      for (const member of previousMembers) if (member !== root) expect(liveMembers).not.toContain(member);
      previousMembers = liveMembers;
      const slide = root.getObjectByName('Slide')!;
      registry.registerAlias(`${path}/RuntimeAlias`, root);
      registry.registerPrefixAlias('RuntimeReference', root);
      registry.registerAlias(`${path}/OldSlide`, slide);
      expect(registry.getNode(authoredAlias)).toBe(root);
      viewer.placements.setEnabledAssignments(new Map([['p', false]]));
      await viewer.placements.disablePlacement(entry);
      expect(members()).toEqual(disabledMembers);
      expect(root.userData.realvirtual.Group).toBe(rootGroup);
      expect(registry.getPathForNode(root)).toBe(path);
      expect(registry.getNode(path)).toBe(root);
      expect(registry.getNode(authoredAlias)).toBe(root);
      expect(registry.getNode(`${path}/RuntimeAlias`)).toBeNull();
      expect(registry.getNodeExact('RuntimeReference/Slide')).toBeNull();
      expect(registry.getNodeByAddress('p')).toBe(root);
      expect(registry.getNode(`${path}/OldSlide`)).toBeNull();
      expect(registry.getPathForNode(slide)).toBeNull();
      expect(registry.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    }
  });

  it('reports recreated roots while an outside consumer holds the disposed instance until rebind', async () => {
    // Phase 3 rebinding, plan-2405 2.1 4a
    // Phase 2 only replaces components and reports the root. The apply transaction
    // will rebind this surviving consumer and then issue one simulation reset.
    const { viewer, entry } = await lifecycleWorld(undefined, true, INNER_URL, 1, reference => {
      reference.userData.realvirtual.Sensor = { UseRaycast: false };
    }, document => {
      const grip = new Object3D(); grip.name = 'OutsideGrip';
      grip.userData.realvirtual = { Grip: {
        PartToGrip: { type: 'ComponentReference', address: '#p', componentType: 'realvirtual.Sensor' },
      } };
      document.add(grip);
    });
    const registry = viewer.registry!;
    const consumer = registry.getAll<RVGrip>('Grip')[0].instance;
    const original = consumer.PartToGrip!;
    expect(original).toBeInstanceOf(RVSensor);
    expect(original.node).toBe(entry.node);
    const dispose = vi.spyOn(original, 'dispose');
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    expect(await viewer.placements.disablePlacement(entry)).toEqual([entry.node]);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(consumer.PartToGrip).toBe(original);
    expect(registry.getByPath('Sensor', registry.getPathForNode(entry.node)!)).not.toBe(original);
    viewer.placements.setEnabledAssignments(new Map([['p', true]]));
    expect(await viewer.placements.enablePlacement(entry)).toEqual([entry.node]);
    expect(consumer.PartToGrip).toBe(original);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(registry.getByPath('Sensor', registry.getPathForNode(entry.node)!)).not.toBe(original);
  });

  it('tears down nested roots inside-out and rebuilds outside-in, with one event per instance root', async () => {
    const { viewer, entry, events, decodes } = await lifecycleWorld(asset => {
      asset.userData.realvirtual = { ...asset.userData.realvirtual, PlacementSwitchProbe: {} };
    }, true, OUTER_URL);
    const inner = entry.node.getObjectByName('Cell_1')!;
    const outerProbe = probes.find(probe => probe.node === entry.node)!;
    const innerProbe = probes.find(probe => probe.node === inner)!;
    const outerBake = viewer.placements.instanceOf(entry.node)!.baked;
    const innerBake = viewer.placements.instanceOf(inner)!.baked;
    events.added.length = 0; events.removed.length = 0; events.order.length = 0;
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    expect(events.removed).toEqual([inner, entry.node]);
    expect(innerProbe.dispose).toHaveBeenCalledTimes(1);
    expect(outerProbe.dispose).toHaveBeenCalledTimes(1);
    expect(innerProbe.dispose.mock.invocationCallOrder[0]).toBeLessThan(outerProbe.dispose.mock.invocationCallOrder[0]);
    expect(getComponentInstances(entry.node)).toEqual([]);
    expect(getComponentInstances(inner)).toEqual([]);
    expect(viewer.placements.instanceOf(inner)).toBeNull();
    expect(viewer.registry!.getNodeByAddress(CELL_REF_NODE_ID, 'p')).toBeNull();
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    viewer.placements.setEnabledAssignments(new Map([['p', true]]));
    await viewer.placements.enablePlacement(entry);
    const newInner = entry.node.getObjectByName('Cell_1')!;
    expect(newInner).not.toBe(inner);
    expect(events.added).toEqual([entry.node, newInner]);
    expect(viewer.placements.instanceOf(entry.node)!.baked).toBe(outerBake);
    expect(viewer.placements.instanceOf(newInner)!.baked).toBe(innerBake);
    expect(decodes).toEqual([OUTER_URL, INNER_URL]);
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(viewer.placements.progress).toEqual({ state: 'idle', total: 2, materialized: 2, pending: 0, missing: 0 });
  });

  it('switches one nested occurrence while keeping its reference and the other copy of the same file live', async () => {
    const { viewer, entry } = await lifecycleWorld(undefined, true, OUTER_URL, 2);
    const child = entry.node.getObjectByName('Cell_1')!;
    const nested = occurrenceEntry(child, `p/${CELL_REF_NODE_ID}`);
    const other = viewer.registry!.getNodeByAddress(CELL_REF_NODE_ID, 'q')!;
    const otherInstance = viewer.placements.instanceOf(other);
    expect(otherInstance).not.toBeNull();
    viewer.placements.setEnabledAssignments(new Map([[nested.occurrence, false]]));
    await viewer.placements.disablePlacement(nested);
    expect(viewer.registry!.getNodeByAddress(CELL_REF_NODE_ID, 'p')).toBe(child);
    expect(viewer.registry!.getNodeByAddress('nid-slide', nested.occurrence)).toBeNull();
    expect(viewer.placements.instanceOf(other)).toBe(otherInstance);
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(viewer.placements.progress).toMatchObject({ total: 3, materialized: 3, pending: 0, missing: 0 });
    viewer.placements.setEnabledAssignments(new Map([[nested.occurrence, true]]));
    await viewer.placements.enablePlacement(nested);
    expect(viewer.registry!.getNodeByAddress('nid-slide', nested.occurrence)).not.toBeNull();
    expect(viewer.placements.instanceOf(other)).toBe(otherInstance);
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    expect(viewer.placements.progress).toMatchObject({ total: 4, materialized: 4, pending: 0, missing: 0 });
  });

  it('checks cycle and placement-cap guards when a previously disabled nested occurrence is enabled', async () => {
    const cyclic = world((asset, url) => {
      if (url === SELF_URL) setEnabled(asset.getObjectByName('Self_1')!, false);
    });
    const p = cyclic.entry('p', SELF_URL);
    cyclic.instancer.materializeDeferred([p]); await cyclic.instancer.whenMaterialized();
    const child = p.node.getObjectByName('Self_1')!;
    const nested = occurrenceEntry(child, 'p/nid-self', SELF_URL);
    cyclic.instancer.setEnabledAssignments(new Map([[nested.occurrence, true]]));
    await cyclic.instancer.enablePlacement(nested);
    expect(cyclic.refused).toHaveBeenCalledWith(expect.objectContaining({ node: child, reason: 'cycle' }));
    expect(cyclic.registry.instanceOf(child)).toBeNull();
    expect(cyclic.decodes).toEqual([SELF_URL]);

    const capped = world((asset, url) => {
      if (url === OUTER_URL) setEnabled(asset.getObjectByName('Cell_1')!, false);
    });
    capped.instancer.maxPlacementsPerLoad = 1;
    const outer = capped.entry();
    capped.instancer.materializeDeferred([outer]); await capped.instancer.whenMaterialized();
    const inner = outer.node.getObjectByName('Cell_1')!;
    const innerEntry = occurrenceEntry(inner, `p/${CELL_REF_NODE_ID}`);
    capped.instancer.setEnabledAssignments(new Map([[innerEntry.occurrence, true]]));
    await capped.instancer.enablePlacement(innerEntry);
    expect(capped.capped).toHaveBeenCalledTimes(1);
    expect(capped.registry.instanceOf(inner)).toBeNull();
    expect(capped.instancer.progress).toMatchObject({ total: 1, materialized: 1, pending: 0, missing: 0 });
  });

  it('keeps counters in step through off -> on -> off -> on and reuses the same bake without rebaking', async () => {
    const { viewer, entry, decodes } = await lifecycleWorld(undefined, false, OUTER_URL);
    expect(viewer.placements.progress.total).toBe(0);
    let bake: unknown;
    for (const enabled of [true, false, true, false]) {
      viewer.placements.setEnabledAssignments(new Map([['p', enabled]]));
      if (enabled) await viewer.placements.enablePlacement(entry);
      else await viewer.placements.disablePlacement(entry);
      expect(viewer.placements.progress).toEqual({ state: 'idle', total: enabled ? 2 : 0, materialized: enabled ? 2 : 0, pending: 0, missing: 0 });
      expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      if (enabled) {
        const current = viewer.placements.instanceOf(entry.node)!.baked;
        if (bake) expect(current).toBe(bake); else bake = current;
      }
    }
    expect(decodes).toEqual([OUTER_URL, INNER_URL]);
  });

  it('applies overrides routed into a base-off child when that child is later enabled', async () => {
    const w = world((asset, url) => {
      if (url === OUTER_URL) setEnabled(asset.getObjectByName('Cell_1')!, false);
    });
    const p = w.entry();
    setAssetOverrides(p.node, { byAddress: { [`${CELL_REF_NODE_ID}#nid-slide`]: { Drive: { TargetSpeed: 321 } } } });
    w.instancer.materializeDeferred([p]); await w.instancer.whenMaterialized();
    const child = p.node.getObjectByName('Cell_1')!;
    const entry = occurrenceEntry(child, `p/${CELL_REF_NODE_ID}`);
    expect(w.registry.instanceOf(child)).toBeNull();
    expect(w.instancer.routedOverrideCount).toBe(0);
    w.instancer.setEnabledAssignments(new Map([[entry.occurrence, true]]));
    await w.instancer.enablePlacement(entry);
    expect(child.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(321);
    w.instancer.setEnabledAssignments(new Map([[entry.occurrence, false]]));
    await w.instancer.disablePlacement(entry);
    w.instancer.setEnabledAssignments(new Map([[entry.occurrence, true]]));
    await w.instancer.enablePlacement(entry);
    expect(child.getObjectByName('Slide')!.userData.realvirtual.Drive.TargetSpeed).toBe(321);
    expect(w.instancer.progress).toMatchObject({ total: 2, materialized: 2, pending: 0, missing: 0 });
    expect(getProblems().filter(p => p.code === 'override-orphaned')).toEqual([]);
  });

  it('activates component features when base-off content is first enabled', async () => {
    const ensure = vi.fn(async (_types: Iterable<string>) => undefined);
    const w = world(asset => {
      asset.userData.realvirtual = { ...asset.userData.realvirtual, PlacementSwitchProbe: {} };
    }, { ensureComponentTypes: ensure });
    const entry = w.entry('p', INNER_URL, false);
    w.instancer.materializeDeferred([entry]); await w.instancer.whenMaterialized();
    expect(ensure).not.toHaveBeenCalled();
    w.instancer.setEnabledAssignments(new Map([['p', true]]));
    await w.instancer.enablePlacement(entry);
    expect(ensure.mock.calls.some(([types]) => [...types].includes('PlacementSwitchProbe'))).toBe(true);
    expect(w.registry.instanceOf(entry.node)).not.toBeNull();
  });

  it('resolves no-op calls without rebuilding, removing or recounting content', async () => {
    const { viewer, entry, events } = await lifecycleWorld();
    const instance = viewer.placements.instanceOf(entry.node);
    const before = viewer.placements.progress;
    events.added.length = 0; events.removed.length = 0;
    await viewer.placements.enablePlacement(entry);
    await viewer.placements.enablePlacement(entry);
    expect(viewer.placements.instanceOf(entry.node)).toBe(instance);
    expect(viewer.placements.progress).toEqual(before);
    expect(events.added).toEqual([]); expect(events.removed).toEqual([]);
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    await viewer.placements.disablePlacement(entry);
    await viewer.placements.disablePlacement(entry);
    expect(events.removed).toEqual([entry.node]);
    expect(viewer.placements.progress).toMatchObject({ total: 0, materialized: 0, pending: 0, missing: 0 });
  });

  it('refuses both lifecycle calls for embedded provenance with the named reason', async () => {
    const w = world(); const entry = w.entry();
    setAssetReference(entry.node, { ...getAssetReference(entry.node)!, embedded: true });
    await expect(w.instancer.disablePlacement(entry)).rejects.toThrow('placement-embedded-not-switchable');
    await expect(w.instancer.enablePlacement(entry)).rejects.toThrow('placement-embedded-not-switchable');
    expect(w.decodes).toEqual([]);
  });
});

describe('removed socket occurrence recipes', () => {
  it.each([false, true])('refuses stale enable after detaching a tool initially enabled=%s', async enabled => {
    const occurrence = `p/${CELL_REF_NODE_ID}`;
    const { viewer, entry, events, decodes } = await lifecycleWorld((asset, url) => {
      if (url !== OUTER_URL) return;
      const socket = asset.getObjectByName('Cell_1')!;
      socket.userData.realvirtual.AssetSocket = {};
      delete socket.userData.realvirtual.PlacementMeta;
      delete socket.userData.realvirtual.AssetReference;
    }, true, OUTER_URL, 1, reference => setAssetOverrides(reference, { byAddress: {
      [`#${CELL_REF_NODE_ID}`]: { AssetReference: { assetId: 'socket-tool', path: INNER_URL, enabled } },
    } }));
    const socket = viewer.registry!.getNodeByAddress(CELL_REF_NODE_ID, 'p')!;
    const stale = occurrenceEntry(socket, occurrence);
    setAssetOverrides(entry.node, { byAddress: { [`#${CELL_REF_NODE_ID}`]: { AssetReference: {} } } });
    await viewer.placements.reconcile(entry.node);
    const progress = viewer.placements.progress;
    const built = [...events.added];
    const decoded = [...decodes];
    viewer.placements.setEnabledAssignments(new Map([[occurrence, true]]));
    expect(await viewer.placements.enablePlacement(stale)).toEqual([]);
    expect(viewer.placements.instanceOf(socket)).toBeNull();
    expect(socket.children).toEqual([]);
    expect(getAssetReference(socket)).toBeNull();
    expect(viewer.placements.progress).toEqual(progress);
    expect(events.added).toEqual(built);
    expect(decodes).toEqual(decoded);
    expect(viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });
});

describe('placement switch concurrency without timers', () => {
  it.each([false, true])('holds a pre-existing waiter through disable and final enabled=%s, resolving exactly once', async finalEnabled => {
    const w = world(); const entry = w.entry('p', INNER_URL);
    const started = gate<void>(); const resolving = gate<string>();
    const rebuilding = gate<void>(); const init = gate<void>();
    const register = vi.fn(() => { trackInitWork(init.promise); rebuilding.resolve(); });
    cleanups.push(() => { resolving.resolve(INNER_URL); init.resolve(); });
    w.instancer.materializeDeferred([entry], {
      resolveUrl: () => { started.resolve(); return resolving.promise; }, register,
    });
    await started.promise;
    const settled = vi.fn(() => ({ state: w.instancer.state, instance: w.instancer.instanceOf(entry.node) }));
    const ready = w.instancer.whenMaterialized().then(settled);
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    const disabled = w.instancer.disablePlacement(entry);
    const switched = [disabled];
    if (finalEnabled) {
      w.instancer.setEnabledAssignments(new Map([['p', true]]));
      switched.push(w.instancer.enablePlacement(entry));
    }
    resolving.resolve(INNER_URL);
    if (finalEnabled) {
      await rebuilding.promise;
      expect(w.instancer.state).toBe('materializing');
      expect(settled).not.toHaveBeenCalled();
      init.resolve();
    }
    await Promise.all([...switched, ready]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.results[0].value).toEqual({ state: 'idle', instance: w.instancer.instanceOf(entry.node) });
    expect(w.instancer.instanceOf(entry.node) !== null).toBe(finalEnabled);
    expect(register).toHaveBeenCalledTimes(finalEnabled ? 1 : 0);
    expect(w.missing).not.toHaveBeenCalled();
  });

  it('keeps scene readiness pending until a queued enable and its content build have finished', async () => {
    const { viewer, entry } = await lifecycleWorld(undefined, false);
    const started = gate<void>(); const activation = gate<void>();
    const original = viewer.features.ensureForComponentTypes.bind(viewer.features);
    const ensure = vi.spyOn(viewer.features, 'ensureForComponentTypes').mockImplementation(async types => {
      started.resolve(); await activation.promise; return original(types);
    });
    cleanups.push(() => { activation.resolve(); ensure.mockRestore(); });
    viewer.placements.setEnabledAssignments(new Map([['p', true]]));
    const enabled = viewer.placements.enablePlacement(entry);
    let ready = false;
    const sceneReady = viewer.whenSceneReady().then(() => { ready = true; });
    await started.promise;
    expect(viewer.placements.state).toBe('materializing');
    expect(ready).toBe(false);
    activation.resolve();
    await Promise.all([enabled, sceneReady]);
    expect(ready).toBe(true);
    expect(viewer.placements.progress).toEqual({ state: 'idle', total: 1, materialized: 1, pending: 0, missing: 0 });
  });
  it('keeps disable and scene readiness pending until fresh authored root init settles', async () => {
    const started = gate<void>(); const init = gate<void>();
    let hold = false;
    registerComponent({
      type: 'PlacementSwitchAsyncProbe', schema: {},
      create: node => ({ node, isOwner: true, init: () => {
        if (hold) { trackInitWork(init.promise); started.resolve(); }
      } }),
    });
    cleanups.push(() => { init.resolve(); });
    const { viewer, entry } = await lifecycleWorld(undefined, true, INNER_URL, 1, reference => {
      reference.userData.realvirtual.PlacementSwitchAsyncProbe = {};
    });
    hold = true;
    viewer.placements.setEnabledAssignments(new Map([['p', false]]));
    const switched = vi.fn();
    const disabled = viewer.placements.disablePlacement(entry).then(switched);
    const ready = vi.fn();
    const sceneReady = viewer.whenSceneReady().then(ready);
    await started.promise;
    expect(viewer.placements.state).toBe('materializing');
    expect(switched).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    init.resolve();
    await Promise.all([disabled, sceneReady]);
    expect(switched).toHaveBeenCalledWith([entry.node]);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(viewer.placements.state).toBe('idle');
  });

  it('cancels an in-flight build when disabled, without a missing hook or leaked counters', async () => {
    const w = world(); const entry = w.entry('p', INNER_URL);
    const started = gate<void>(); const resolving = gate<string>();
    w.instancer.materializeDeferred([entry], { resolveUrl: () => { started.resolve(); return resolving.promise; } });
    await started.promise;
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    const disabled = w.instancer.disablePlacement(entry);
    resolving.resolve(INNER_URL);
    await disabled;
    expect(w.registry.instanceOf(entry.node)).toBeNull();
    expect(entry.node.children).toEqual([]);
    expect(w.missing).not.toHaveBeenCalled();
    expect(w.instancer.progress).toEqual({ state: 'idle', total: 0, materialized: 0, pending: 0, missing: 0 });
  });

  it('retries through the normal build when enable supersedes disable while its teardown waits', async () => {
    const w = world(); const entry = w.entry('p', INNER_URL);
    const started = gate<void>(); const init = gate<void>();
    const register = vi.fn(() => { trackInitWork(init.promise); started.resolve(); });
    w.instancer.materializeDeferred([entry], { register });
    await started.promise;
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    const disabled = w.instancer.disablePlacement(entry);
    // The disable must drain init before its synchronous content teardown.
    await Promise.resolve();
    w.instancer.setEnabledAssignments(new Map([['p', true]]));
    const enabled = w.instancer.enablePlacement(entry);
    init.resolve();
    await Promise.all([disabled, enabled]);
    expect(w.registry.instanceOf(entry.node)).not.toBeNull();
    expect(register).toHaveBeenCalledTimes(1);
    expect(entry.node.userData[RV_PLACEMENT_DISABLED_KEY]).toBeUndefined();
    expect(w.instancer.progress).toEqual({ state: 'idle', total: 1, materialized: 1, pending: 0, missing: 0 });
  });

  it('builds the latest enabled state after an older pending build was suppressed', async () => {
    const w = world(); const entry = w.entry('p', INNER_URL);
    const started = gate<void>(); const resolving = gate<string>();
    const resolveUrl = vi.fn(() => { started.resolve(); return resolving.promise; });
    w.instancer.materializeDeferred([entry], { resolveUrl }); await started.promise;
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    const disabled = w.instancer.disablePlacement(entry);
    w.instancer.setEnabledAssignments(new Map([['p', true]]));
    const enabled = w.instancer.enablePlacement(entry);
    resolving.resolve(INNER_URL);
    await Promise.all([disabled, enabled]);
    expect(w.registry.instanceOf(entry.node)).not.toBeNull();
    expect(w.instancer.progress).toEqual({ state: 'idle', total: 1, materialized: 1, pending: 0, missing: 0 });
    expect(w.missing).not.toHaveBeenCalled();
    expect(w.decodes).toEqual([INNER_URL]);
  });

  it('abandons old switch continuations on a document change without writing into the new generation', async () => {
    const w = world(); const old = w.entry('p', INNER_URL);
    const started = gate<void>(); const resolving = gate<string>();
    w.instancer.materializeDeferred([old], { resolveUrl: () => { started.resolve(); return resolving.promise; } });
    await started.promise;
    const resolved = vi.fn();
    const waiting = w.instancer.whenMaterialized().then(resolved);
    w.instancer.setEnabledAssignments(new Map([['p', false]]));
    const disabled = w.instancer.disablePlacement(old);
    w.instancer.setEnabledAssignments(new Map([['p', true]]));
    const enabled = w.instancer.enablePlacement(old);
    w.instancer.clearDocument({ documentRoots: [w.scene] });
    // The old document's waiter resolves on abort without waiting for its URL
    // resolver or the obsolete switch tail; the new document has its own waiters.
    await waiting;
    expect(resolved).toHaveBeenCalledTimes(1);
    old.node.removeFromParent();
    const fresh = w.entry('p', INNER_URL);
    w.instancer.materializeDeferred([fresh]); await w.instancer.whenMaterialized();
    const progress = w.instancer.progress;
    resolving.resolve(INNER_URL);
    await Promise.all([disabled, enabled]);
    expect(old.node.children).toEqual([]);
    expect(w.registry.instanceOf(fresh.node)).not.toBeNull();
    expect(w.registry.stats().instances).toBe(1);
    expect(w.instancer.progress).toEqual(progress);
    expect(w.missing).not.toHaveBeenCalled();
    expect(resolved).toHaveBeenCalledTimes(1);
  });

  it('does not count or register an old build if a nested-refusal callback synchronously changes the document', async () => {
    let w!: ReturnType<typeof world>;
    let fresh: DeferredPlacementEntry | undefined;
    const register = vi.fn((_entry: DeferredPlacementEntry) => undefined);
    w = world(undefined, {
      registerDefault: register,
      onNestedRefused: () => {
        w.instancer.clearDocument({ documentRoots: [w.scene] });
        w.scene.clear();
        fresh = w.entry('q', INNER_URL);
        w.instancer.materializeDeferred([fresh]);
      },
    });
    const old = w.entry('p', SELF_URL, false);
    w.instancer.materializeDeferred([old]);
    w.instancer.setEnabledAssignments(new Map([['p', true]]));
    await w.instancer.enablePlacement(old);
    await w.instancer.whenMaterialized();
    expect(fresh).toBeDefined();
    expect(register.mock.calls.map(([entry]) => entry.node)).toEqual([fresh!.node]);
    expect(w.registry.instanceOf(old.node)).toBeNull();
    expect(w.registry.instanceOf(fresh!.node)).not.toBeNull();
    expect(w.instancer.progress).toEqual({ state: 'idle', total: 1, materialized: 1, pending: 0, missing: 0 });
  });
});

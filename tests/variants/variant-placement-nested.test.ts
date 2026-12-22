// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2405 §9.2: real apply transaction, viewer, bake, nested discovery and DES. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../../src/behaviors/Source';
import '../../src/core/engine/rv-signal-connector';
import '../../src/core/engine/rv-mu-data-writer';
import { registerAllBehaviors } from '../../src/core/behaviors';
import { createVariantsRuntime, type VariantsRuntime } from '../../src/plugins/variants/variants-runtime';
import { ModelCache } from '../../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../../src/core/engine/rv-pick-build-port';
import { getAssetReference, overrideBaseOf, setAssetReference, setAssetOverrides } from '../../src/core/engine/rv-asset-reference';
import { getNodeId, setNodeId } from '../../src/core/engine/rv-node-id';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { getSceneStore } from '../../src/core/hmi/scene/scene-store-singleton';
import { setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { parseGlbChunks } from '../../src/core/persistence/rv-glb-chunks';
import { getSceneBaseProvider } from '../../src/core/hmi/rv-run-lease';
import { resetProblemsForTests } from '../../src/core/hmi/problems-store';
import { placementSwitchRefusal } from '../../src/core/engine/rv-placement-enabled';
import { getCapabilities, registerCapabilities } from '../../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../../src/core/engine/rv-signal-binding-manager';
import { rebindSignalTargets } from '../../src/core/params/rv-placement-observers';
import { slotDeclare } from '../../src/core/engine/rv-slot-io';
import type { RVGrip } from '../../src/core/engine/rv-grip';
import type { RVDrive } from '../../src/core/engine/rv-drive';
import type { RVDriveGear } from '../../src/core/engine/rv-drive-gear';
import type { RVTransportSurface } from '../../src/core/engine/rv-transport-surface';
import type { RVSignalConnector } from '../../src/core/engine/rv-signal-connector';
import type { FieldKey } from '../../src/core/params/rv-param-field';
import { installFakeDocumentProject, type FakeDocumentProject } from '../helpers/fake-document-project';
import {
  bootNestedViewer, referenceNode, treeFor, CELL_REF_NODE_ID, INNER_URL, OUTER_URL, type Booted,
} from '../helpers/nested-placement-fixture';

const MISSING = 'blob:rv-test/variant-missing.glb';
const DOCUMENT = { id: 'doc_variant_placement_nested', name: 'VariantLayout', path: 'scenes/VariantLayout.glb' };
const enabled = (address: string): FieldKey => ({ address, component: 'AssetReference', field: 'enabled' });
const valueKey: FieldKey = { address: 'p#value', component: 'Source', field: 'Interval' };
const childKey = enabled(`p#${CELL_REF_NODE_ID}`);
const reference = (address: string, componentType: string) => ({ type: 'ComponentReference', address, componentType });
let boot: Booted | null = null;
let runtime: VariantsRuntime | null = null;
let project: FakeDocumentProject | null = null;
let restoreSceneStore: (() => void) | null = null;
const releases: Array<() => void> = [];

afterEach(() => {
  for (const off of releases.splice(0)) off();
  runtime?.dispose(); runtime = null;
  restoreSceneStore?.(); restoreSceneStore = null;
  boot?.h.dispose(); boot = null;
  project?.restore(); project = null;
  vi.restoreAllMocks(); resetProblemsForTests(); localStorage.clear();
});

async function world(opts: {
  outer?: boolean; base?: boolean; second?: string; third?: string;
  sceneStore?: boolean;
  asset?(asset: Group, url: string): void;
  document?(document: Group, placement: Object3D): void;
} = {}) {
  boot = await bootNestedViewer();
  const viewer = boot.h.viewer;
  const decodes: string[] = [];
  viewer.placements.setModelCache(new ModelCache({ loadAsync: async (url: string) => {
    decodes.push(url);
    const asset = treeFor(url);
    if (url === INNER_URL) {
      const payload = new Object3D(); payload.name = 'Value'; setNodeId(payload, 'value');
      payload.userData.realvirtual = { ...payload.userData.realvirtual, Source: { Interval: 10 } };
      asset.add(payload);
    }
    opts.asset?.(asset, url);
    return { scene: asset };
  } } as unknown as GLTFLoader, {
    uber: () => viewer.placementUberMaterial, isWebGPU: () => viewer.isWebGPU,
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
  }));
  const document = new Group(); document.name = 'VariantLayout';
  const p = referenceNode('P', 'p', opts.outer ? OUTER_URL : INNER_URL, true, [0, 0, 0]);
  setAssetReference(p, { ...getAssetReference(p)!, enabled: opts.base ?? true }); document.add(p);
  for (const [id, url] of [['q', opts.second], ['r', opts.third]] as const) {
    if (!url) continue;
    const n = referenceNode(id.toUpperCase(), id, url, true, [5, 0, 0]);
    setAssetReference(n, { ...getAssetReference(n)!, enabled: false }); document.add(n);
  }
  opts.document?.(document, p);
  const bytes = new Uint8Array(await objectToGlb(document));
  const originalBytes = bytes.slice();
  registerAllBehaviors(viewer.behaviors);
  let scene: SceneStore | null = null;
  if (opts.sceneStore) {
    project = installFakeDocumentProject({ documents: [DOCUMENT], files: { [DOCUMENT.path]: bytes.slice() } });
    const previous = getSceneStore();
    scene = new SceneStore(viewer);
    setSceneStore(scene);
    const installed = scene;
    restoreSceneStore = () => { installed.dispose(); setSceneStore(previous!); };
    await scene.openDocument(DOCUMENT.id, { updateUrl: false, modeDecidedByCaller: true });
  } else {
    await viewer.loadModel('variant-layout.glb', { data: bytes.slice().buffer });
  }
  await viewer.whenSceneReady();
  viewer.simulationKernel!.setMode('des');
  runtime = createVariantsRuntime({ viewer: () => viewer, documentLoadId: () => 'placement-document' });
  await runtime.bindDocument({ userData: {} }, { applyActive: false });
  let resets = 0, bounds = 0;
  releases.push(viewer.on('simulation-reset', () => { resets++; }));
  releases.push(viewer.simulationKernel!.onDesLifecycle!(e => { if (e.type === 'bound') bounds++; }));
  const rt = runtime;
  async function variant(name: string, values: Array<[FieldKey, number | boolean]>) {
    const id = (rt.create(name) as { id: string }).id;
    for (const [key, value] of values) expect((await rt.store.set(id, key, value)).ok).toBe(true);
    return id;
  }
  return { viewer, rt, variant, scene, bytes, originalBytes, decodes, events: boot,
    counts: () => ({ resets, bounds }), node: (id: string, occ = '') => viewer.registry!.getNodeByAddress(id, occ),
  };
}

describe('variant placement structure and transaction context', () => {
  it('outer OFF never builds inner content, even when the target says inner ON', async () => {
    const w = await world({ outer: true, base: false });
    const build = vi.spyOn(w.viewer.bakeRegistry, 'instantiate');
    const id = await w.variant('Off', [[enabled('#p'), false], [childKey, true]]);
    expect((await w.rt.activate(id)).ok).toBe(true);
    expect(build).not.toHaveBeenCalled(); expect(w.decodes).toEqual([]);
    expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
  });

  it('installs parent ON / child OFF before discovery, overriding the outer override without contaminating captured bases', async () => {
    const w = await world({ outer: true, base: false, second: MISSING, asset: (asset, url) => {
      if (url !== OUTER_URL) return;
      const child = asset.getObjectByName('Cell_1')!;
      setAssetReference(child, { ...getAssetReference(child)!, enabled: false });
    }, document: (_doc, p) => {
      setAssetOverrides(p, { byAddress: { [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: true } } } });
    } });
    const overrides = JSON.stringify(w.node('p')!.userData.realvirtual.AssetOverrides);
    const build = vi.spyOn(w.viewer.bakeRegistry, 'instantiate');
    const childBuilds = () => build.mock.calls.filter(([, root]) => getNodeId(root) === CELL_REF_NODE_ID).length;
    const id = await w.variant('Outer only', [[enabled('#p'), true], [childKey, false]]);
    expect((await w.rt.activate(id)).ok).toBe(true);
    const child = w.node(CELL_REF_NODE_ID, 'p')!;
    expect(w.viewer.placements.instanceOf(w.node('p')!)).not.toBeNull();
    expect(w.viewer.placements.instanceOf(child)).toBeNull();
    expect(getAssetReference(w.node('p')!)?.enabled).toBe(false);
    // Plan 2.3: file false -> document override true -> variant target false.
    // getAssetReference normalises true to absence; raw extras retain the document override.
    expect(overrideBaseOf(child, 'AssetReference', 'enabled')).toEqual({ has: true, value: false });
    expect(child.userData.realvirtual.AssetReference.enabled).toBe(true);
    expect(w.viewer.placements.enabledOf({ node: child, occurrence: `p/${CELL_REF_NODE_ID}` })).toBe(false);
    expect(childBuilds()).toBe(0);
    expect(w.node('p')!.userData.realvirtual.AssetOverrides.byAddress[`#${CELL_REF_NODE_ID}`])
      .toEqual({ AssetReference: { enabled: true } });
    expect(JSON.stringify(w.node('p')!.userData.realvirtual.AssetOverrides)).toBe(overrides);
    expect(w.rt.index.infoOf(childKey)).toMatchObject({ state: 'overridden', value: false });
    expect(w.rt.store.baseOf(childKey)).toEqual({ kind: 'value', value: true });
    expect(w.decodes).toEqual([OUTER_URL]); expect(build).toHaveBeenCalledTimes(1);
    expect((await w.rt.activate(null)).ok).toBe(true);
    expect(getAssetReference(w.node('p')!)?.enabled).toBe(false);
    expect(w.node(CELL_REF_NODE_ID, 'p')).toBeNull();
    expect(childBuilds()).toBe(0);
    expect(JSON.stringify(w.node('p')!.userData.realvirtual.AssetOverrides)).toBe(overrides);
    const bad = await w.variant('Fails', [[enabled('#p'), true], [childKey, false], [enabled('#q'), true]]);
    const failed = await w.rt.activate(bad);
    expect(failed).toMatchObject({ ok: false, error: 'rebuild-failed', detail: expect.stringContaining('placement-build-failed') });
    expect(w.viewer.placements.instanceOf(w.node('p')!)).toBeNull();
    expect(getAssetReference(w.node('p')!)?.enabled).toBe(false);
    expect(w.decodes).not.toContain(INNER_URL);
    // Starting from Base refills the cache from the live scene. The child is
    // absent under its OFF parent; a failed apply cannot commit a captured base.
    expect(w.rt.store.baseOf(childKey)).toBeUndefined();
    expect(JSON.stringify(w.node('p')!.userData.realvirtual.AssetOverrides)).toBe(overrides);
    expect((await w.rt.activate(id)).ok).toBe(true);
    expect(w.rt.store.baseOf(childKey)).toEqual({ kind: 'value', value: true });
    expect(w.decodes).not.toContain(INNER_URL);
    expect(childBuilds()).toBe(0);
    expect(w.counts()).toEqual({ resets: 4, bounds: 4 });

    // The document's parent is OFF. Keep it ON while removing the child's variant
    // layer to exercise the child's base state: the outer override must win again.
    const baseChild = await w.variant('Parent with base child', [[enabled('#p'), true]]);
    expect((await w.rt.activate(baseChild)).ok).toBe(true);
    const baseChildNode = w.node(CELL_REF_NODE_ID, 'p')!;
    const baseChildInstance = w.viewer.placements.instanceOf(baseChildNode);
    expect(baseChildInstance).not.toBeNull();
    expect(overrideBaseOf(baseChildNode, 'AssetReference', 'enabled')).toEqual({ has: true, value: false });
    expect(baseChildNode.userData.realvirtual.AssetReference.enabled).toBe(true);
    expect(w.viewer.placements.enabledOf({ node: baseChildNode, occurrence: `p/${CELL_REF_NODE_ID}` })).toBe(true);
    expect(w.rt.store.baseOf(childKey)).toEqual({ kind: 'value', value: true });
    expect(childBuilds()).toBe(1);
    expect(w.decodes).toContain(INNER_URL);
    expect(JSON.stringify(w.node('p')!.userData.realvirtual.AssetOverrides)).toBe(overrides);
    expect(w.counts()).toEqual({ resets: 5, bounds: 5 });

    expect(await w.rt.activate(bad)).toMatchObject({ ok: false, error: 'rebuild-failed',
      detail: expect.stringContaining('placement-build-failed') });
    expect(w.rt.store.sceneVariant).toBe(baseChild);
    const restoredChild = w.node(CELL_REF_NODE_ID, 'p')!;
    expect(w.viewer.placements.instanceOf(restoredChild)).not.toBeNull();
    expect(w.viewer.placements.instanceOf(restoredChild)).not.toBe(baseChildInstance);
    expect(overrideBaseOf(restoredChild, 'AssetReference', 'enabled')).toEqual({ has: true, value: false });
    expect(restoredChild.userData.realvirtual.AssetReference.enabled).toBe(true);
    expect(w.viewer.placements.enabledOf({ node: restoredChild, occurrence: `p/${CELL_REF_NODE_ID}` })).toBe(true);
    expect(w.rt.store.baseOf(childKey)).toEqual({ kind: 'value', value: true });
    expect(childBuilds()).toBe(2);
    expect(JSON.stringify(w.node('p')!.userData.realvirtual.AssetOverrides)).toBe(overrides);
    expect(w.counts()).toEqual({ resets: 6, bounds: 6 });
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('base OFF, variant ON applies fresh content values, reconfigures DES and captures the untouched base', async () => {
    const w = await world({ base: false });
    const control = w.viewer.simulationKernel!.desControl()!;
    const reconfigure = vi.spyOn(control, 'reconfigureFromExtras');
    const id = await w.variant('Built', [[enabled('#p'), true], [valueKey, 3]]);
    const result = await w.rt.activate(id);
    expect(result.ok).toBe(true);
    expect(w.node('value', 'p')!.userData.realvirtual.Source.Interval).toBe(3);
    expect(w.rt.store.baseOf(valueKey)).toEqual({ kind: 'value', value: 10 });
    expect(reconfigure).toHaveBeenCalledTimes(1);
    expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
    expect((await w.rt.activate(null)).ok).toBe(true);
    expect(w.node('value', 'p')).toBeNull();
    expect(w.viewer.placements.instanceOf(w.node('p')!)).toBeNull();
    expect(w.counts()).toEqual({ resets: 2, bounds: 2 });
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('reset ops install explicit undefined and restore the absent default before any build', async () => {
    const w = await world();
    const assignment = vi.spyOn(w.viewer.placements, 'setEnabledAssignments');
    const off = await w.variant('Off', [[enabled('#p'), false]]);
    expect((await w.rt.activate(off)).ok).toBe(true);
    expect((await w.rt.activate(null)).ok).toBe(true);
    const target = assignment.mock.calls.at(-1)![0]!;
    expect(target.has('p')).toBe(true); expect(target.get('p') === undefined).toBe(true);
    expect(w.viewer.placements.instanceOf(w.node('p')!)).not.toBeNull();
    expect(w.node('p')!.userData.realvirtual.AssetReference.enabled).toBeUndefined();
    expect(w.viewer.placements.enabledOf({ node: w.node('p')!, occurrence: 'p' })).toBe(true);
  });

  it('an uncaptured child reset reads the fresh authored false instead of turning it ON', async () => {
    const w = await world({ outer: true, base: false, asset: (asset, url) => {
      if (url === OUTER_URL) {
        const child = asset.getObjectByName('Cell_1')!;
        setAssetReference(child, { ...getAssetReference(child)!, enabled: false });
      }
    } });
    const a = await w.variant('Hidden child override', [[enabled('#p'), false], [childKey, true]]);
    const b = await w.variant('Authored child', [[enabled('#p'), true]]);
    expect((await w.rt.activate(a)).ok).toBe(true);
    expect(w.rt.store.baseOf(childKey)).toBeUndefined();
    const assignment = vi.spyOn(w.viewer.placements, 'setEnabledAssignments');
    expect((await w.rt.activate(b)).ok).toBe(true);
    const target = assignment.mock.calls.at(-1)![0]!;
    expect(target.has(`p/${CELL_REF_NODE_ID}`)).toBe(true);
    expect(target.get(`p/${CELL_REF_NODE_ID}`) === undefined).toBe(true);
    expect(w.decodes).toEqual([OUTER_URL]);
    expect(getAssetReference(w.node(CELL_REF_NODE_ID, 'p')!)?.enabled).toBe(false);
    expect(w.rt.store.baseOf(childKey)).toEqual({ kind: 'value', value: false });
    expect((await w.rt.activate(null)).ok).toBe(true);
    expect(getAssetReference(w.node('p')!)?.enabled).toBe(false);
  });

  it('keys sibling occurrences independently even though both assets carry the same child id', async () => {
    const w = await world({ outer: true, base: false, second: OUTER_URL });
    const id = await w.variant('Two', [[enabled('#p'), true], [childKey, false], [enabled('#q'), true]]);
    expect((await w.rt.activate(id)).ok).toBe(true);
    expect(w.viewer.placements.instanceOf(w.node(CELL_REF_NODE_ID, 'p')!)).toBeNull();
    expect(w.viewer.placements.instanceOf(w.node(CELL_REF_NODE_ID, 'q')!)).not.toBeNull();
    expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('restores the previous active variant, its rebuilt field values and its persistent assignment on failure', async () => {
    const w = await world({ base: false, second: MISSING });
    const good = await w.variant('Good', [[enabled('#p'), true], [valueKey, 4]]);
    const bad = await w.variant('Bad', [[enabled('#p'), false], [enabled('#q'), true]]);
    expect((await w.rt.activate(good)).ok).toBe(true);
    const oldContent = w.node('value', 'p');
    expect((await w.rt.activate(bad))).toMatchObject({ ok: false, error: 'rebuild-failed',
      detail: expect.stringContaining('placement-build-failed') });
    expect(w.rt.store.sceneVariant).toBe(good);
    expect(w.node('value', 'p')).not.toBe(oldContent);
    expect(w.node('value', 'p')!.userData.realvirtual.Source.Interval).toBe(4);
    expect(w.rt.store.baseOf(valueKey)).toEqual({ kind: 'value', value: 10 });
    expect(w.viewer.placements.enabledOf({ node: w.node('p')!, occurrence: 'p' })).toBe(true);
    expect((await w.rt.activate(null)).ok).toBe(true);
    expect(getAssetReference(w.node('p')!)?.enabled).toBe(false);
    expect(w.counts()).toEqual({ resets: 3, bounds: 3 });
  });

  it('restores the base assignment after a failure following field writes without adopting the variant as a base', async () => {
    const outside: FieldKey = { address: '#outside', component: 'Source', field: 'Interval' };
    const w = await world({ document: doc => {
      const source = new Object3D(); source.name = 'Outside'; setNodeId(source, 'outside');
      source.userData.realvirtual = { ...source.userData.realvirtual, Source: { Interval: 10 } }; doc.add(source);
    } });
    const reconfigure = vi.spyOn(w.viewer.simulationKernel!.desControl()!, 'reconfigureFromExtras');
    reconfigure.mockImplementationOnce(() => { throw new Error('injected reconfiguration failure'); });
    const id = await w.variant('Fails after writes', [[enabled('#p'), false], [outside, 3]]);
    expect((await w.rt.activate(id))).toMatchObject({ ok: false, error: 'rebuild-failed',
      detail: expect.stringContaining('injected reconfiguration failure') });
    expect(w.viewer.placements.instanceOf(w.node('p')!)).not.toBeNull();
    expect(w.viewer.placements.enabledOf({ node: w.node('p')!, occurrence: 'p' })).toBe(true);
    expect(w.node('p')!.userData.realvirtual.AssetReference.enabled).toBeUndefined();
    expect(w.node('outside')!.userData.realvirtual.Source.Interval).toBe(10);
    expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
  });

  it.each(['missing asset', 'partial build', 'registration error', 'error after registration', 'silent registration failure'] as const)(
    'rolls back %s to the previous structure and assignment with one reset and one DES rebind', async failure => {
      const missing = failure === 'missing asset';
      const w = await world({ second: missing ? MISSING : INNER_URL, third: failure === 'partial build' ? MISSING : undefined });
      if (failure.includes('registration')) {
        const registry = w.viewer.registry!, original = registry.registerOccurrence.bind(registry);
        let failed = false;
        vi.spyOn(registry, 'registerOccurrence').mockImplementation((node, occurrence, options) => {
          if (occurrence !== 'q' || failed) return original(node, occurrence, options);
          failed = true;
          if (failure === 'silent registration failure') return 0;
          if (failure === 'error after registration') original(node, occurrence, options);
          throw new Error('injected registration failure');
        });
      }
      const values: Array<[FieldKey, boolean]> = [[enabled('#p'), false], [enabled('#q'), true]];
      if (failure === 'partial build') values.push([enabled('#r'), true]);
      const id = await w.variant('Fails', values);
      const result = await w.rt.activate(id);
      expect(result).toMatchObject({ ok: false, error: 'rebuild-failed', detail: expect.stringContaining('placement-build-failed') });
      expect(w.rt.store.sceneVariant).toBeNull();
      expect(w.viewer.placements.instanceOf(w.node('p')!)).not.toBeNull();
      expect(w.viewer.placements.instanceOf(w.node('q')!)).toBeNull();
      expect(w.viewer.placements.enabledOf({ node: w.node('p')!, occurrence: 'p' })).toBe(true);
      expect(w.viewer.placements.enabledOf({ node: w.node('q')!, occurrence: 'q' })).toBe(false);
      expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
      expect(w.viewer.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    });

  it('embedded provenance refuses with the Phase 2 reason and never loads the source', async () => {
    const w = await world({ base: false, document: (_doc, p) => {
      setAssetReference(p, { ...getAssetReference(p)!, embedded: true });
    } });
    const id = await w.variant('Embedded', [[enabled('#p'), true]]);
    const result = await w.rt.activate(id);
    expect(result).toMatchObject({ ok: false, detail: placementSwitchRefusal(w.node('p')!) });
    expect(w.decodes).toEqual([]); expect(w.rt.store.sceneVariant).toBeNull();
  });

  it('activation and rollback write no document op or bytes (file-untouched)', async () => {
    // node-identity 12: activation is runtime state, observed through the real
    // document and its owned file (documents-projects 6, 7).
    const w = await world({ base: false, second: MISSING, sceneStore: true });
    const on = await w.variant('On', [[enabled('#p'), true]]);
    const bad = await w.variant('Missing', [[enabled('#p'), false], [enabled('#q'), true]]);
    const scene = getSceneStore();
    expect(scene).not.toBeNull();
    expect(scene).toBe(w.scene);
    const document = scene!.document;
    const ops = document.ops.slice();
    const changeSeq = document.changeSeq;
    const revision = scene!.documentExportFacts().revision;
    expect(revision).not.toBeNull();
    expect(document.dirty).toBe(false);
    const backend = project!.backend;
    const save = vi.spyOn(backend, 'writeDocument');
    const before = await backend.readDocument(DOCUMENT);
    expect(before).not.toBeNull();
    expect(before!.revision).toBe(revision);
    const storedBytes = before!.bytes.slice();
    const ids = ['p', 'q'];
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
    const storedExtras = (bytes: Uint8Array) => {
      const json = parseGlbChunks(bytes).json as unknown as { nodes: Array<{
        extras?: { realvirtual?: { NodeId?: string; AssetReference?: { enabled?: boolean } } };
      }> };
      return ids.map(id => {
        const node = json.nodes.find(n => n.extras?.realvirtual?.NodeId === id);
        expect(node?.extras?.realvirtual?.AssetReference?.enabled).toBe(false);
        return encode(node!.extras);
      });
    };
    const extras = storedExtras(storedBytes);
    const liveReferences = () => ids.map(id => encode(w.node(id)!.userData.realvirtual.AssetReference));
    const references = liveReferences();
    async function expectUntouched() {
      expect(scene!.document).toBe(document);
      expect(document.ops).toHaveLength(ops.length);
      document.ops.forEach((op, i) => expect(op).toBe(ops[i]));
      expect(document.dirty).toBe(false);
      expect(document.changeSeq).toBe(changeSeq);
      expect(scene!.documentExportFacts().revision).toBe(revision);
      expect(save).not.toHaveBeenCalled(); expect(project!.writes).toEqual([]);
      const stored = await backend.readDocument(DOCUMENT);
      expect(stored).not.toBeNull();
      expect(stored!.revision).toBe(revision);
      expect(stored!.bytes).toEqual(storedBytes);
      expect(storedExtras(stored!.bytes)).toEqual(extras);
      expect(liveReferences()).toEqual(references);
      expect(w.bytes).toEqual(w.originalBytes);
    }
    expect((await w.rt.activate(on)).ok).toBe(true);
    expect(w.rt.store.sceneVariant).toBe(on);
    expect(w.rt.store.baseOf(enabled('#p'))).toEqual({ kind: 'value', value: false });
    expect(w.rt.index.infoOf(enabled('#p'))).toMatchObject({ state: 'overridden', value: true });
    const baseProvider = getSceneBaseProvider()!;
    const switchKey = '#p|AssetReference|enabled';
    expect(baseProvider.sceneOverrideKeys().has(switchKey)).toBe(true);
    expect(baseProvider.baseValueOf(switchKey)).toEqual({ kind: 'value', value: false });
    // Save bookkeeping carries the active override separately from the authored
    // reference. No save writer should ever need to recover it from live extras.
    const activeSnapshot = w.rt.store.snapshot();
    expect(activeSnapshot).toMatchObject({ active: on, variants: expect.arrayContaining([
      expect.objectContaining({ id: on, overrides: [expect.objectContaining({ ...enabled('#p'), value: true })] }),
    ]) });
    expect(w.viewer.placements.instanceOf(w.node('p')!)).not.toBeNull();
    await expectUntouched();
    expect(await w.rt.activate(bad)).toMatchObject({ ok: false, error: 'rebuild-failed',
      detail: expect.stringContaining('placement-build-failed') });
    expect(w.rt.store.sceneVariant).toBe(on);
    expect(w.rt.store.snapshot()).toEqual(activeSnapshot);
    expect(w.rt.index.infoOf(enabled('#p'))).toMatchObject({ state: 'overridden', value: true });
    expect(baseProvider.sceneOverrideKeys().has(switchKey)).toBe(true);
    expect(baseProvider.baseValueOf(switchKey)).toEqual({ kind: 'value', value: false });
    expect(w.viewer.placements.instanceOf(w.node('p')!)).not.toBeNull();
    expect(w.viewer.placements.instanceOf(w.node('q')!)).toBeNull();
    await expectUntouched();
    expect((await w.rt.activate(null)).ok).toBe(true);
    await expectUntouched();
    expect(w.rt.index.infoOf(enabled('#p'))).toMatchObject({ state: 'elsewhere' });
    expect(baseProvider.sceneOverrideKeys().has(switchKey)).toBe(false);
    expect(w.counts()).toEqual({ resets: 3, bounds: 3 });
  });
});

describe('surviving consumers of replaced root components', () => {
  it('re-resolves signal binding slots at unchanged paths without a bindings-changed edit or accumulating callbacks', () => {
    const root = new Group(); root.name = 'Layout';
    const placement = new Object3D(); placement.name = 'P'; root.add(placement);
    placement.userData.realvirtual = { MUDataWriter: {} };
    const registry = new NodeRegistry();
    registry.registerNode('Layout', root); registry.registerNode('Layout/P', placement);
    const store = new SignalStore();
    store.register('PLC.Text', '__iface__/PLC.Text', 'initial', 'PLCOutputText');
    store.registerSignalProvider({ interfaceId: 'plc', signal: 'PLC.Text' }, true);
    const inputs: unknown[] = [];
    function writer(index: number) {
      const instance = { ValueText: null };
      slotDeclare(instance, 'ValueText', 'setter', { apply: value => { inputs[index] = value; } });
      registry.register('MUDataWriter', 'Layout/P', instance);
      return instance;
    }
    writer(0);
    const manager = new SignalBindingManager(store, registry);
    try {
      manager.applyMappings('outside-consumer', root, [{ kind: 'direct-property', componentPath: 'P', slot: 'ValueText',
        signal: 'PLC.Text', interfaceId: 'plc', direction: 'plcOutput', enabled: true }]);
      manager.tick(0.02); expect(inputs[0]).toBe('initial');
      const edit = vi.fn(); const off = manager.addBindingsChangedListener(edit);
      try {
        for (let cycle = 1; cycle <= 3; cycle++) {
          const replacement = writer(cycle);
          rebindSignalTargets(manager); manager.tick(0.02);
          const stale = inputs.slice(0, cycle);
          store.set('PLC.Text', `cycle-${cycle}`);
          expect(inputs[cycle]).toBe(`cycle-${cycle}`);
          expect(inputs.slice(0, cycle)).toEqual(stale);
          const slot = manager.getElementSlots('outside-consumer').find(s => s.slot === 'ValueText');
          expect(slot?.kind).toBe('direct-property');
          if (slot && slot.kind !== 'unavailable') expect(slot.instance).toBe(replacement);
        }
        expect(edit).not.toHaveBeenCalled();
        expect(placement.userData.realvirtual).toEqual({ MUDataWriter: {} });
      } finally { off(); }
    } finally { manager.dispose(); }
  });

  it('rebinds Grip, Drive_Gear, TransportSurface and SignalConnector before reset through three A → B → A cycles', async () => {
    // Exercise the opt-in carry contract without changing Drive's ordinary load policy.
    const capabilities = getCapabilities('Drive');
    const { onPreBake, runtimeClone, ...rest } = capabilities;
    const registration = { ...rest, ...(onPreBake ? { onPreBake } : {}), ...(runtimeClone ? { runtimeClone } : {}) };
    registerCapabilities('Drive', { ...registration, carriesToPlacementRoot: true });
    releases.push(() => registerCapabilities('Drive', registration));
    const w = await world({ second: MISSING, asset: (asset, url) => {
      if (url !== INNER_URL) return;
      asset.userData.realvirtual = { ...asset.userData.realvirtual, Drive: { Direction: 'LinearX' } };
      const signal = new Object3D(); signal.name = 'Inside'; setNodeId(signal, 'inside-signal');
      signal.userData.realvirtual = { ...signal.userData.realvirtual, PLCOutputBool: { Name: 'Inside', Status: { Value: true } } };
      asset.add(signal);
    }, document: (doc, p) => {
      p.userData.realvirtual.Sensor = { UseRaycast: false };
      const add = (name: string, extras: Record<string, unknown>) => {
        const n = new Object3D(); n.name = name; setNodeId(n, name);
        n.userData.realvirtual = { ...n.userData.realvirtual, ...extras }; doc.add(n);
      };
      add('Grip', { Grip: { DirectlyGrip: true, PartToGrip: reference('#p', 'realvirtual.Sensor') } });
      add('Slave', { Drive: { Direction: 'LinearX' }, Drive_Gear: { MasterDrive: reference('#p', 'realvirtual.Drive') } });
      add('Belt', { TransportSurface: { DriveReference: reference('#p', 'realvirtual.Drive') } });
      add('Target', { PLCInputBool: { Name: 'Target', Status: { Value: false } } });
      add('Connector', { SignalConnector: { Mode: 'Copy', SourceBool: reference('p#inside-signal', 'realvirtual.PLCOutputBool'),
        TargetBool: reference('#Target', 'realvirtual.PLCInputBool') } });
    } });
    const reg = w.viewer.registry!;
    const grip = reg.getAll<RVGrip>('Grip')[0].instance;
    const gear = reg.getAll<RVDriveGear>('Drive_Gear')[0].instance;
    const belt = reg.getAll<RVTransportSurface>('TransportSurface')[0].instance;
    const connector = reg.getAll<RVSignalConnector>('SignalConnector')[0].instance;
    const off = await w.variant('Off', [[enabled('#p'), false]]);
    const initialSlots = w.viewer.signalReapply.size;
    const originalSensor = grip.PartToGrip;
    const removed = vi.spyOn(originalSensor!, 'removeMuEnterListener');
    const assertReferences = () => {
      const root = w.node('p')!, path = reg.getPathForNode(root)!;
      const sensor = reg.getByPath('Sensor', path);
      const drive = reg.getByPath<RVDrive>('Drive', path);
      expect(grip.PartToGrip).toBe(sensor); expect(grip.partToGripSensor).toBe(sensor);
      expect(gear.MasterDrive).toBe(drive); expect(gear.masterDrive).toBe(drive);
      expect(belt.DriveReference).toBe(drive); expect(belt.drive).toBe(drive);
      expect(gear.slaveDrive!.driveBehaviors.filter(b => b === gear)).toHaveLength(1);
    };
    const originalReset = w.viewer.resetSimulation.bind(w.viewer);
    vi.spyOn(w.viewer, 'resetSimulation').mockImplementation(() => { assertReferences(); originalReset(); });
    // Both the deferred reset request and its eventual flush see the rebound instances.
    releases.push(w.viewer.on('simulation-reset', assertReferences));
    for (let cycle = 0; cycle < 3; cycle++) {
      expect((await w.rt.activate(off)).ok).toBe(true); assertReferences();
      const parkedPosition = gear.slaveDrive!.currentPosition;
      gear.update(0.02);
      expect(gear.slaveDrive!.currentPosition).toBe(parkedPosition);
      expect(grip.PartToGrip).not.toBe(originalSensor);
      expect(connector.SourceBool).toBeNull();
      expect((await w.rt.activate(null)).ok).toBe(true); assertReferences();
      const master = gear.masterDrive!;
      master.currentPosition = cycle + 2;
      master.currentSpeed = cycle + 1;
      gear.update(0.02);
      expect(gear.slaveDrive!.currentPosition).toBe(master.currentPosition * gear.GearFactor + gear.Offset);
      expect(gear.slaveDrive!.currentSpeed).toBe(master.currentSpeed * gear.GearFactor);
      expect(connector.SourceBool).toBe(reg.getPathForNode(w.node('inside-signal', 'p')!));
      expect(w.viewer.signalReapply.size).toBe(initialSlots);
      expect(reg.getAll('Grip')).toHaveLength(1); expect(reg.getAll('Sensor')).toHaveLength(1);
      expect(reg.getAll('TransportSurface')).toHaveLength(1);
      expect(reg.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
    }
    const bad = await w.variant('Rollback references', [[enabled('#p'), false], [enabled('#q'), true]]);
    expect((await w.rt.activate(bad))).toMatchObject({ ok: false, error: 'rebuild-failed' });
    assertReferences();
    expect(w.viewer.signalReapply.size).toBe(initialSlots);
    expect(removed).toHaveBeenCalled();
    expect(w.counts()).toEqual({ resets: 7, bounds: 7 });
  });
});

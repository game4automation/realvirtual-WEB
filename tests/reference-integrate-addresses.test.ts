// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real loader/base switch: scene/index equality and three world positions.
 * External DES/experiment stores are deliberately outside this document test. */
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';
import { Group, Vector3, type Object3D } from 'three';
const io = vi.hoisted(() => ({ bodies: new Map<string, Uint8Array>() }));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => { const glb = io.bodies.get(slot); return glb ? { glb, revision: 'rev', target: 'opfs' } : null; }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => { io.bodies.set(write.sceneId, write.glb); return { revision: 'rev', target: 'opfs' }; }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { io.bodies.delete(slot); }), sceneGlbBodyRevision: vi.fn(async () => null),
}));
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../src/core/hmi/scene/rv-scene-mutations';
import { clearSceneSyncNotices } from '../src/core/hmi/scene/rv-scene-live-sync';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { resetProjectStore } from '../src/core/project/project-store';
import { clearAllDocumentAliases } from '../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearAllProblems, getProblems, reportProblem } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { integratedNodeId } from '../src/core/engine/rv-reference-integrate-ids';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { inventoryStoredReferences } from '../src/core/engine/rv-stored-reference-sites';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, dataUrlOf, findByName, makeSignalInner, referenceNode, toArrayBuffer, type Booted } from './helpers/nested-placement-fixture';

let booted: Booted | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;
const CLEAN = { unindexed: [], stale: [], wrong: [] };
beforeAll(async () => {
  // Keep the cold import/renderer setup out of the occurrence/undo/redo probes.
  // Production still loads this code on demand; no timeout or assertion changes.
  await Promise.all([
    import('../src/core/hmi/scene/scene-base-switch-apply'),
    import('../src/core/hmi/scene/scene-store-base-lifecycle'),
    import('../src/core/hmi/scene/rv-scene-glb-bake'),
    import('../src/core/hmi/scene/rv-scene-glb-bake-integrate'),
    import('../src/core/hmi/scene/rv-integrate-payload'),
    import('../src/core/engine/rv-reference-integrate-addresses'),
    import('../src/core/engine/rv-reference-integrate-trust'),
  ]);
  const warm = await bootRealLoaderViewer();
  try {
    const [{ ensureComponentTypes }, { lazyCoreComponentFeatures }] = await Promise.all([
      import('../src/core/engine/rv-component-features'), import('../src/core/engine/rv-lazy-core-components'),
    ]);
    await ensureComponentTypes(['IntegratedReference', 'InstanceScope'], warm.h.viewer.features, lazyCoreComponentFeatures);
    await warm.h.viewer.loadModel('integration-addresses-warmup.glb', { data: await objectToGlb(makeSignalInner()) });
    await warm.h.viewer.whenSceneReady();
  } finally { warm.h.dispose(); }
});
async function resetWorld() {
  localStorage.clear(); clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null); clearSceneMutationListeners();
  setOpenDocumentBase(null); resetProjectStore(); clearAllProblems(); clearSceneSyncNotices(); io.bodies.clear();
  await __clearDraftStoresForTests();
}
function disposeWorld() {
  store?.dispose(); store = null; project?.restore(); project = null; booted?.h.dispose(); booted = null;
  resetProjectStore(); clearAllScenes(); clearAllDocumentAliases(); setOpenDocumentBase(null); clearSceneMutationListeners(); clearSceneSyncNotices();
}

// Each phase has its own ordinary test budget. Undo/Redo use the same real
// document and marker, without repeating the integration as fixture work.
for (const count of [1, 2]) describe.sequential(`integrated addresses with ${count} occurrence(s)`, () => {
  let viewer: Booted['h']['viewer'];
  let sw: Awaited<ReturnType<SceneStore['baseSwitch']>>;
  let positions: () => number[][];
  let before: number[][];
  let markerId: string;
  let markerProblems: ReturnType<typeof getProblems>;
  let stage = 'fixture';
  const diag = (actual: unknown) => `count=${count}, stage=${stage}: ${JSON.stringify(actual)}`;
  const audit = () => { const actual = viewer.registry!.auditIdIndex(); expect(actual, diag(actual)).toEqual(CLEAN); };
  const samePositions = () => positions().forEach((p, i) => p.forEach((v, j) =>
    expect(v, diag({ probe: i, axis: j, actual: p, expected: before[i] })).toBeCloseTo(before[i][j], 5)));

  beforeAll(async () => {
    await resetWorld();
    const part = makeSignalInner();
    for (const [name, id, pos] of [
      ['AxisA', 'axis-a', [1.7, 0.4, 0.1]], ['AxisB', 'axis-b', [2.3, 0.8, -0.2]], ['AxisC', 'axis-c', [1.9, 1.2, 0.3]],
    ] as const) {
      const axis = new Group(); axis.name = name; axis.position.set(pos[0], pos[1], pos[2]); setNodeId(axis, id);
      // Three position probes need surviving nodes, not three extra simulated axes.
      // AxisA retains the variant target; the others use the existing socket claim.
      if (id === 'axis-a') axis.userData.realvirtual.Drive = { Direction: 'LinearX', TargetSpeed: 0 };
      else axis.userData.realvirtual.AssetSocket = { Accepts: [] };
      part.add(axis);
    }
    const url = dataUrlOf(await objectToGlb(part)); const layout = new Group(); layout.name = 'Layout';
    layout.add(referenceNode('Cell_P', 'p', url, true, [10, 0, 2], 'cat:cell'));
    if (count === 2) layout.add(referenceNode('Cell_Q', 'q', url, true, [20, 1, 4], 'cat:cell'));
    const chunks = parseGlbChunks(await objectToGlb(layout));
    const scenes = chunks.json.scenes as Array<{ extras?: Record<string, unknown> }>;
    scenes[0].extras = { realvirtual: { idVersion: 1,
      Variants: { version: 1, variants: [{ id: 'inactive', name: 'Inactive', overrides: [{ address: 'p#axis-a', component: 'Drive', field: 'TargetSpeed', value: 12 }] }] },
      Macros: [{ name: 'inspect', steps: [{ kind: 'command', args: { address: 'p#axis-a' } }] }],
    } };
    const bytes = rebuildGlbWithJson(chunks);
    stage = 'viewer boot'; booted = await bootRealLoaderViewer(); viewer = booted.h.viewer;
    const { LayoutPlannerPlugin } = await import('../src/plugins/layout-planner'); viewer.use(new LayoutPlannerPlugin());
    project = installFakeDocumentProject({ documents: [{ id: 'doc-addresses', path: 'scenes/Addresses.glb', name: 'Addresses', section: 'scenes' } as never],
      files: { 'scenes/Addresses.glb': bytes } });
    store = new SceneStore(viewer); stage = 'openDocument'; await store.openDocument('doc-addresses', { updateUrl: false });
    stage = 'initial whenSceneReady'; await viewer.whenSceneReady();
    positions = (): number[][] => {
      const cell = findByName(viewer.currentModelRoot!, 'Cell_P')!;
      return ['AxisA', 'AxisB', 'AxisC'].map(name => {
        const axis = findByName(cell, name)!; expect(axis, diag({ name, found: !!axis })).toBeTruthy();
        return axis.getWorldPosition(new Vector3()).toArray();
      });
    };
    before = positions(); audit(); sw = await store.baseSwitch();
  });
  afterAll(disposeWorld);

  it('integrates in one marker with the index, positions and rewritten addresses intact', async () => {
    onTestFailed(() => console.error(`integration address test stopped at: ${stage}`));
    stage = 'integrate (capture, dry bake and projection reload)';
    await sw.integrate(count === 2 ? ['p', 'q'] : ['p'], { all: true }); stage = 'integrated whenSceneReady'; await viewer.whenSceneReady();
    audit(); samePositions();
    const ids: string[] = []; viewer.currentModelRoot!.traverse((n: Object3D) => { const id = identityIdOf(n); if (id) ids.push(id); });
    expect(ids, diag(ids)).toContain(integratedNodeId('p', 'axis-a'));
    if (count === 2) expect(ids, diag(ids)).toContain(integratedNodeId('q', 'axis-a'));
    expect(new Set(ids).size, diag(ids)).toBe(ids.length);
    const marker = store!.document.ops.at(-1)!; markerId = marker.id;
    const baked = await sw.bytesOf(markerId); expect(baked, diag({ markerId, bytes: baked?.byteLength })).toBeTruthy();
    const json = parseGlbChunks(toArrayBuffer(baked!)).json;
    const sites = inventoryStoredReferences(json).sites;
    expect(sites.some(s => s.kind === 'variant' && s.address === `#${integratedNodeId('p', 'axis-a')}`), diag(sites)).toBe(true);
    expect(sites.filter(s => s.kind !== 'macro').every(s => !/^p[#/]|^q[#/]/.test(s.fullAddress ?? '')), diag(sites)).toBe(true);
    expect(sites.some(s => s.kind === 'macro' && s.address === 'p#axis-a'), diag(sites)).toBe(true);
    expect(getProblems(), diag(getProblems())).toContainEqual(expect.objectContaining({ code: 'integration-macros-unchanged' }));
    markerProblems = getProblems().filter(problem => problem.id.startsWith(`integrate:${markerId}:`));
    expect(markerProblems, diag(markerProblems)).toHaveLength(1);
    expect(markerProblems[0].detail, diag(markerProblems)).toContain('inspect');
    stage = 'integration complete';
  });

  if (count === 1) {
    it('undo restores the index and positions and withdraws only this marker diagnostics', async () => {
      expect(markerId, diag({ markerId })).toBeTruthy();
      reportProblem({ id: 'integrate:another-marker:keep', code: 'keep', severity: 'info', title: 'Unrelated marker', detail: 'Must survive undo.' });
      stage = 'undo'; await store!.undo(); stage = 'undo whenSceneReady'; await viewer.whenSceneReady(); audit(); samePositions();
      expect(getProblems().filter(problem => problem.id.startsWith(`integrate:${markerId}:`)), diag(getProblems())).toEqual([]);
      expect(getProblems().some(problem => problem.id === 'integrate:another-marker:keep'), diag(getProblems())).toBe(true);
    });

    it('redo restores the index, positions and marker diagnostics', async () => {
      expect(store!.document.canRedo(), diag(store!.document.redoBranch())).toBe(true);
      stage = 'redo'; await store!.redo(); stage = 'redo whenSceneReady'; await viewer.whenSceneReady(); audit(); samePositions();
      expect(getProblems().map(problem => problem.id), diag(getProblems()))
        .toEqual(expect.arrayContaining(markerProblems.map(problem => problem.id)));
      stage = 'complete';
    });
  }
});

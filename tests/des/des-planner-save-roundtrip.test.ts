// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2438 Phase 1 (LOP #345) — the REAL round trip: planner document with a placement,
 * des.setEnd and des.seed.set one after the other, SceneStore.save() (the real bake), reopen the
 * saved GLB, both values are there. Before the fix the save failed with
 * `NodeNotFoundError ... Simulation` when the registered top-level parent path was `''`
 * (add path `/Simulation`, field path `Simulation`).
 *
 * Real: viewer + loader, layout planner, SceneStore, bake, registry. Fake: project storage
 * (real compare-and-swap) and the in-memory draft body store — same harness as
 * baseline-placement-save-roundtrip.test.ts.
 *
 * Transient case: with a transient SceneStore the settings are changed and the autosave interval
 * elapses on a controlled clock — no persistence write happens.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Group } from 'three';

const h = vi.hoisted(() => ({ bodies: new Map<string, Uint8Array>(), revision: 0 }));

vi.mock('../../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => {
    const glb = h.bodies.get(slot);
    return glb ? { glb, revision: `rev-${slot}`, target: 'opfs' as const } : null;
  }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => {
    h.bodies.set(write.sceneId, write.glb);
    return { revision: `rev${++h.revision}`, target: 'opfs' as const };
  }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { h.bodies.delete(slot); }),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));

import { SceneStore } from '../../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { writeSceneGlbBody } from '../../src/core/hmi/scene/rv-scene-glb-io';
import { clearAllScenes, setDraftScope } from '../../src/core/hmi/scene/rv-scene-storage';
import { clearSceneMutationListeners } from '../../src/core/hmi/scene/rv-scene-mutations';
import { setOpenDocumentBase } from '../../src/core/editor/active-asset-store';
import { resetProjectStore } from '../../src/core/project/project-store';
import { clearAllDocumentAliases } from '../../src/core/project/rv-doc-alias';
import { __clearDraftStoresForTests } from '../../src/core/ops/rv-document-drafts';
import { clearAllProblems } from '../../src/core/hmi/problems-store';
import { setActiveEditTarget } from '../../src/core/hmi/rv-edit-target';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import {
  applyDesClockSettings, applyDesMasterSeed, findDesManager, DES_MANAGER_COMPONENT, DES_END_TIME_FIELD, DES_MASTER_SEED_FIELD,
} from '../../src/core/material-flow/des-manager-node';
import { installFakeDocumentProject, type FakeDocumentProject } from '../helpers/fake-document-project';
import { makeDraftScene } from '../../src/core/hmi/scene/rv-scene-types';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { guardModuleLoadsInTestBodies, warmModules } from '../helpers/module-load-guard';
import { bootRealLoaderViewer, dataUrlOf, innerDataUrl, jsonNodes, referenceNode, type Booted } from '../helpers/nested-placement-fixture';

const DOC_ID = 'doc_des_roundtrip';
const DOC_PATH = 'scenes/DesLayout.glb';

let innerUrl = '';
let booted: Booted | null = null;
let store: SceneStore | null = null;
let project: FakeDocumentProject | null = null;
let urlBefore = '';

async function layoutBytes(): Promise<ArrayBuffer> {
  const root = new Group(); root.name = 'Layout';
  root.add(referenceNode('Cell_A', 'plc-cell-a', innerUrl, true, [10, 0, 0], 'cat:cell'));
  return objectToGlb(root);
}

async function boot(opts: { transient?: boolean } = {}) {
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  project = installFakeDocumentProject({
    documents: [{ id: DOC_ID, path: DOC_PATH, name: 'DesLayout', section: 'scenes' } as never],
    files: { [DOC_PATH]: new Uint8Array((await layoutBytes()).slice(0)) },
  });
  store = new SceneStore(viewer);
  setSceneStore(store);
  if (opts.transient) await store.openTransient(makeDraftScene({ kind: 'builtin', url: dataUrlOf(await layoutBytes()), label: 'Shared cell' }, 'Shared cell'));
  else await store.openDocument(DOC_ID, { updateUrl: false });
  await viewer.whenSceneReady();
  return { viewer, store };
}

async function setUp(): Promise<void> {
  urlBefore = window.location.href;
  localStorage.clear();
  clearAllScenes(); clearAllDocumentAliases(); setDraftScope(null); clearSceneMutationListeners();
  setOpenDocumentBase(null); resetProjectStore(); clearAllProblems();
  await __clearDraftStoresForTests();
  h.bodies.clear(); vi.mocked(writeSceneGlbBody).mockClear();
  if (!innerUrl) innerUrl = await innerDataUrl();
}

function tearDown(): void {
  vi.useRealTimers();
  setActiveEditTarget(null);
  store?.dispose(); store = null;
  setSceneStore(null as never);
  project?.restore(); project = null;
  booted?.h.dispose(); booted = null;
  resetProjectStore(); clearAllScenes(); clearAllDocumentAliases(); setOpenDocumentBase(null); clearSceneMutationListeners();
  window.history.replaceState(window.history.state, '', urlBefore);
}

/** The freshly created document of the last describe: `document.create` plus one placement. */
async function bootFreshDocument() {
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  viewer.use(new LayoutPlannerPlugin());
  project = installFakeDocumentProject({ documents: [], files: {} });
  const fresh = new SceneStore(viewer);
  store = fresh;
  setSceneStore(fresh);
  const documentId = await fresh.createEmpty('HRL-Durchstich');
  await fresh.openDocument(documentId, { updateUrl: false });
  await viewer.whenSceneReady();
  await fresh.applyOp({
    id: 'op_fresh_place', ts: Date.now(), schemaV: 1, kind: 'addPlacement',
    placement: { id: 'plc-fresh-1', catalogId: 'cat:cell', glbUrl: innerUrl, label: 'Cell_Fresh', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
  } as never);
  await viewer.whenSceneReady();
  return { viewer, store: fresh, documentId };
}

// LOP #403: the first boot, save and reopen of a file pull ~180 modules through the dev server.
// All three boot shapes run once here, before any timed body; the guard fails a body that still
// loads on demand.
await warmModules(async () => {
  for (const shape of ['document', 'transient', 'fresh'] as const) {
    await setUp();
    try {
      const fresh = shape === 'fresh' ? await bootFreshDocument() : null;
      const b = fresh ?? await boot({ transient: shape === 'transient' });
      await applyDesClockSettings(b.viewer, null, { end: 7200 });
      await applyDesMasterSeed(b.viewer, null, 43);
      if (shape === 'transient') continue;
      await b.store.save();
      await b.store.openDocument(fresh?.documentId ?? DOC_ID, { updateUrl: false });
      await b.viewer.whenSceneReady();
    } finally { tearDown(); }
  }
});
// The pick-structure build worker imports its own two modules, once per worker.
guardModuleLoadsInTestBodies({ allow: [/\/src\/core\/engine\/rv-pick-(build|structure)\.ts$/] });

beforeEach(setUp);
afterEach(tearDown);

describe('planner document with a placement, Simulation node under the real registry path', () => {
  it('des.setEnd then des.seed.set → save → reopen: both values are in the saved GLB and the reopened scene', async () => {
    const { viewer, store: s } = await boot();
    const view = viewer;

    expect(await applyDesClockSettings(view, null, { end: 7200 })).toEqual({ ok: true });
    expect(await applyDesMasterSeed(view, null, 43)).toEqual({ ok: true });

    expect(await s.save(), 'the save must not fail with NodeNotFoundError').toBe('saved');
    const saved = project!.files.get(DOC_PATH)!;
    const node = jsonNodes(saved).find((n) => n.name === 'Simulation') as { extras: { realvirtual: Record<string, Record<string, unknown>> } } | undefined;
    expect(node, 'the Simulation node is in the saved file').toBeDefined();
    expect(node!.extras.realvirtual[DES_MANAGER_COMPONENT]).toMatchObject({ [DES_END_TIME_FIELD]: 7200, [DES_MASTER_SEED_FIELD]: 43 });

    // close + open the saved GLB again
    await s.openDocument(DOC_ID, { updateUrl: false });
    await viewer.whenSceneReady();
    const reopened = findDesManager(viewer.scene);
    expect(reopened?.endTime).toBe(7200);
    expect(reopened?.masterSeed).toBe(43);
    expect(viewer.currentModelRoot!.getObjectByName('Cell_A'), 'the placement survived').toBeTruthy();
  });
});

describe('a transient workspace is not autosaved by the settings commands', () => {
  it('end and seed change, the autosave interval elapses on a fake clock: no persistence write', async () => {
    const { viewer, store: s } = await boot({ transient: true });
    expect(s.isTransient()).toBe(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.mocked(writeSceneGlbBody).mockClear();
    const filesBefore = new Map(project!.files);

    expect(await applyDesClockSettings(viewer, null, { end: 7200 })).toEqual({ ok: true });
    expect(await applyDesMasterSeed(viewer, null, 43)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(writeSceneGlbBody).not.toHaveBeenCalled();
    expect(project!.files.get(DOC_PATH)).toBe(filesBefore.get(DOC_PATH));
  });

  it('non-vacuity: the same two edits in a persistent workspace DO write after the interval', async () => {
    const { viewer, store: s } = await boot();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.mocked(writeSceneGlbBody).mockClear();
    expect(await applyDesClockSettings(viewer, null, { end: 7200 })).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // The fired autosave's in-flight write is joined explicitly instead of polling real time.
    await s.flushAutosave();
    expect(writeSceneGlbBody).toHaveBeenCalled();
  });
});

// ─── A document created fresh, as `document.create` does it ─────────────
//
// document.create = store.createEmpty(name) + store.openDocument(id) (rv-mcp-scene-tools.createDocument).
// Such a document has never been loaded from a file: the orchestrator observed node paths with a
// leading slash there (`/Hochregallager`, root without a name) — the state that yields parent path ''.

describe('freshly created planner document (document.create), with a placement', () => {
  it('des.setEnd then des.seed.set → save → reopen: parent path empty: saveable, both values there', async () => {
    const { viewer, store, documentId } = await bootFreshDocument();

    const tops = viewer.scene.children.map((c) => [c.name, viewer.registry!.getPathForNode(c)]);
    const r1 = await applyDesClockSettings(viewer, null, { end: 7200 });
    const r2 = await applyDesMasterSeed(viewer, null, 43);
    const ops = store.document.ops.flatMap((o) => ((o as { kind: string; ops?: unknown[] }).kind === 'composite' ? (o as { ops: unknown[] }).ops : [o])) as Array<{ kind: string; nodePath?: string; fieldName?: string; spec?: { parentPath: string } }>;
    // the state that breaks the old code: the top-level child has the registry path '', so the add parent is ''
    expect(tops[1][1]).toBe('');
    const add = ops.find((o) => o.kind === 'addNode')!;
    expect(add.spec!.parentPath).toBe('');
    expect(add.nodePath).toBe('/Simulation');
    for (const o of ops.filter((x) => x.kind === 'setField')) expect(o.nodePath, 'field path = add path').toBe(add.nodePath);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });

    expect(await store.save(), 'the save must not fail with NodeNotFoundError').toBe('saved');
    const saved = [...project!.files.values()].pop()!;
    const node = jsonNodes(saved).find((n) => n.name === 'Simulation') as { extras: { realvirtual: Record<string, Record<string, unknown>> } } | undefined;
    expect(node!.extras.realvirtual[DES_MANAGER_COMPONENT]).toMatchObject({ [DES_END_TIME_FIELD]: 7200, [DES_MASTER_SEED_FIELD]: 43 });

    await store.openDocument(documentId, { updateUrl: false });
    await viewer.whenSceneReady();
    expect(findDesManager(viewer.scene)?.endTime).toBe(7200);
    expect(findDesManager(viewer.scene)?.masterSeed).toBe(43);
  });
});

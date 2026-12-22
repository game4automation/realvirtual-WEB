// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2343 §9.1–9.4, §9.7: the bake reads the LIVE history. A reload double
 * materialises scene ops from that history, then the real asset executor
 * replays the editor half onto a fresh tree/registry. No renderer is needed.
 * §9.5 (phase 2): the camera start position outside tree and log follows the
 * history move through the executor's out-of-tree hook, under one key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene, Vector3 } from 'three';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { sceneDocumentBase } from '../src/core/editor/active-asset-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { fullNodeAddress, getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference, writeSceneSettingField } from '../src/core/engine/rv-asset-reference';
import { storedSimStepHz } from '../src/core/engine/rv-sim-step';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import {
  projectedOps, recomposeProjection,
  type RvRecomposeReloadContext, type RvReloadOutcome,
} from '../src/core/ops/rv-document-projection';
import {
  __clearDraftStoresForTests, DRAFT_AUTOSAVE_DELAY_MS, loadDocumentDraft, RvDraftAutosave,
} from '../src/core/ops/rv-document-drafts';
import { RvDescendController } from '../src/core/ops/rv-document-recompose';
import { RvDocumentStack } from '../src/core/ops/rv-document-stack';
import type { RvCompositeOp, RvOp, RvPrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { RVViewer } from '../src/core/rv-viewer';
import { makeOpFixture } from './helpers/rv-op-fixtures';
import { clearStartPos, hasStartPos, loadStartPos, saveStartPos } from '../src/core/hmi/camera-startpos-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { clearCurrentCameraStart, saveCurrentCameraAsStart } from '../src/plugins/camera-startpos-plugin';
import { RvDocumentTransitionError } from '../src/core/editor/rv-document-lock';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

const P0 = { px: 10, py: 20, pz: 30, tx: 0, ty: 0, tz: 0 };
const P1 = { px: 40, py: 50, pz: 60, tx: 0, ty: 0, tz: 0 };
const P2 = { px: 70, py: 80, pz: 90, tx: 0, ty: 0, tz: 0 };
/** `deriveModelKey('project://line.glb')` — the rig's document key. */
const KEY = 'line';
const PLACEMENT_ID = '23430000-0000-4000-8000-000000000001';
let seq = 0;
const head = () => ({ id: `op_order_${++seq}`, ts: 10_000, schemaV: 1 as const });
const camera = (): RvPrimitiveOp => ({ ...head(), kind: 'setCamera', preset: P1, prev: P0 });
const placement = (): RvPrimitiveOp => {
  const op = makeOpFixture('addPlacement');
  if (op.kind !== 'addPlacement') throw new Error('Wrong fixture');
  return { ...op, ...head(), placement: { ...op.placement, id: PLACEMENT_ID, label: 'Belt' } };
};
const deletion = (): RvPrimitiveOp => ({ ...head(), kind: 'deleteNode', nodePath: 'Asset/Frame' });
const field = (): RvPrimitiveOp => ({
  ...head(), kind: 'setField', nodePath: 'Asset/Box',
  componentType: 'Drive', fieldName: 'TargetSpeed', value: 400, prev: 50,
});
const cam = (preset: typeof P0 | null, prev: typeof P0 | null): RvPrimitiveOp => ({ ...head(), kind: 'setCamera', preset, prev });
const composite = (...ops: RvPrimitiveOp[]): RvCompositeOp => ({ ...head(), kind: 'composite', label: 'Mixed edit', ops });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const disposables: Array<() => void> = [];

/** The SceneStore surface the start-view actions use, over doc. */
const storeOf = (doc: RvDocument) => ({
  applyPlanned: (plan: () => { op: RvOp | null; result: unknown }) => doc.applyPlanned(plan),
}) as unknown as SceneStore;

async function rig(ops: RvOp[]) {
  const scene = new Scene();
  let root = new Group();
  let registry = new NodeRegistry();
  const viewer = {
    scene,
    get currentModelRoot() { return root; },
    get registry() { return registry; },
    currentModelUrl: 'project://line.glb',
    camera: { position: new Vector3(1, 2, 3) }, controls: { target: new Vector3(0, 0, 0) },
    signalStore: null, transportManager: null, groups: undefined, instancePickIndex: undefined,
    getPlugin: () => undefined,
    markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {},
    refitRaycastSubtrees() {}, rebuildIKPaths() {},
    emit() {}, on() { return () => {}; },
  } as unknown as RVViewer;
  const doc = new RvDocument({
    id: `doc_order_${++seq}`, name: 'Line', mode: 'scene',
    executor: new RvUnifiedExecutor(viewer, 'scene'),
  });
  doc.restoreHistory({ ops, redoOps: [], baselineIds: [], baselineFloor: 0, metaDirty: false });
  const asset = new AssetDocument(viewer, {
    id: doc.id, name: 'Line', base: sceneDocumentBase(doc.id, 'Line'), adopt: doc,
  });
  disposables.push(() => { asset.dispose(); doc.dispose(); });

  // This is the production seam: bakeBytes reads doc.ops, never a captured log.
  const bakeBytes = vi.fn(() => materialise(doc.ops));
  const reload = vi.fn(async (context?: RvRecomposeReloadContext): Promise<void | RvReloadOutcome> => {
    const baked = bakeBytes();
    root.removeFromParent();
    root = new Group();
    root.name = 'Asset';
    setNodeId(root, '23430000-0000-4000-8000-000000000002');
    root.userData.cameraStart = baked.cameraStart ?? P0;
    // plan-2330 Teil 2: the bake writes the folded scene settings onto the root.
    const hz = baked.sceneSettings?.fixedTimeStepHz;
    if (typeof hz === 'number') writeSceneSettingField(root, 'fixedTimeStepHz', hz);
    scene.add(root);
    for (const [index, name] of ['Box', 'Frame'].entries()) {
      const node = new Object3D();
      node.name = name;
      setNodeId(node, `23430000-0000-4000-8000-00000000000${index + 3}`);
      node.userData.realvirtual = { Drive: { TargetSpeed: 50 } };
      root.add(node);
    }
    for (const record of baked.placements) {
      const node = new Object3D();
      node.name = record.label;
      setNodeId(node, record.id);
      setAssetReference(node, { assetId: 'belt' });
      node.add(new Object3D());
      root.add(node);
    }
    registry = new NodeRegistry();
    root.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    registry.registerNodeIdsForSubtree(root);
    context?.onTreeReplaced();
  });
  asset.setReprojectTree(reload);
  await recomposeProjection({ doc, reload });
  reload.mockClear();
  bakeBytes.mockClear();
  return { asset, doc, viewer, reload, bakeBytes, get root() { return root; }, get registry() { return registry; } };
}

function expectIndexMatchesTree(h: Awaited<ReturnType<typeof rig>>): void {
  const addresses: string[] = [];
  h.root.traverse((node) => {
    const id = getNodeId(node);
    if (!id) return;
    addresses.push(fullNodeAddress('', id));
    expect(h.registry.getNodeByAddress(id)).toBe(node);
  });
  expect(h.registry.getRegisteredAddresses().sort()).toEqual(addresses.sort());
}

beforeEach(async () => {
  await __clearDraftStoresForTests();
  clearStartPos(KEY);
  resetProblemsForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  setSceneStore(null as unknown as SceneStore);
  clearStartPos(KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetProblemsForTests();
});

describe('plan-2343: live history before reload (§9.1–9.3)', () => {
  it('undo of setCamera in the bound editor bakes the tree from the log without it', async () => {
    const op = camera();
    const h = await rig([op]);
    expect(h.root.userData.cameraStart).toEqual(P1);
    await h.asset.undo();
    expect(h.bakeBytes.mock.results[0].value.cameraStart).toBeNull();
    expect(h.root.userData.cameraStart).toEqual(P0);
    expect(h.doc.ops).toEqual([]);
    expect(h.doc.captureHistory().redoOps).toEqual([op]);
  });

  it('undo of addPlacement removes the reference node from the reprojected tree', async () => {
    const op = placement();
    const h = await rig([op]);
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).not.toBeNull();
    await h.asset.undo();
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).toBeNull();
    expect(h.root.children.map((n) => n.name)).toEqual(['Box', 'Frame']);
    expectIndexMatchesTree(h);
    expect(h.doc.ops).toEqual([]);
    expect(h.doc.captureHistory().redoOps).toEqual([op]);
  });

  it('(a) undo of composite [addPlacement, deleteNode] takes both back, log and tree agree', async () => {
    const mixed = composite(placement(), deletion());
    const h = await rig([mixed]);
    expect(h.registry.getNode('Asset/Frame')).toBeNull();
    await h.asset.undo();
    expect(h.registry.getNode('Asset/Frame')).not.toBeNull();
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).toBeNull();
    expect(h.doc.captureHistory().redoOps).toEqual([mixed]);
    expectIndexMatchesTree(h);
  });

  it('(b) redo of a non-projected op goes through recompose and the tree contains it again', async () => {
    const op = placement();
    const h = await rig([op]);
    await h.asset.undo();
    h.reload.mockClear();
    await h.asset.redo();
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).not.toBeNull();
    expect(h.doc.ops).toEqual([op]);
    expect(h.doc.captureHistory().redoOps).toEqual([]);
    expectIndexMatchesTree(h);
  });

  it('(e) mixed composite: undo then redo restores BOTH halves; an older mixed entry survives a later recompose', async () => {
    const mixed = composite(placement(), deletion(), field());
    const h = await rig([mixed]);
    await h.asset.undo();
    await h.asset.redo();
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).not.toBeNull();
    expect(h.registry.getNode('Asset/Frame')).toBeNull();
    expect(h.registry.getNode('Asset/Box')!.userData.realvirtual.Drive.TargetSpeed).toBe(400);
    h.doc.restoreHistory({ ...h.doc.captureHistory(), ops: [mixed, camera()] });
    await h.asset.undo();
    expect(h.registry.getNode('Asset/Frame')).toBeNull();
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).not.toBeNull();
    expect(h.doc.ops).toEqual([mixed]);
  });

  it('selects composite children recursively for each projection, without changing the history entry', () => {
    const scene = placement();
    const asset = deletion();
    const both = field();
    const nested = composite(asset, both);
    // Writers flatten composites today. Exercise a nested input at the read
    // boundary as well, without widening the persisted op schema in this fix.
    const mixed = { ...composite(), ops: [scene, nested] } as unknown as RvOp;
    const before = JSON.stringify(mixed);
    expect(projectedOps([mixed], 'asset')).toEqual([{ ...mixed, ops: [nested] }]);
    expect(projectedOps([mixed], 'scene')).toEqual([{ ...mixed, ops: [scene, { ...nested, ops: [both] }] }]);
    expect(projectedOps([composite()], 'asset')).toEqual([]);
    expect(JSON.stringify(mixed)).toBe(before);
  });

  it('keeps reference-rewrite ranges on their children when a projection filters siblings', () => {
    const mixed = {
      ...composite(placement(), deletion(), field()),
      meta: { referenceRewriteRanges: [[1, 3] as [number, number]] },
    };
    expect(projectedOps([mixed], 'asset')).toEqual([{
      ...mixed, ops: mixed.ops.slice(1), meta: { referenceRewriteRanges: [[0, 2]] },
    }]);
    expect(mixed.meta.referenceRewriteRanges).toEqual([[1, 3]]);
  });

  it.each(['undo', 'redo'] as const)('(b2) %s: a reload that throws BEFORE the tree is replaced restores the history exactly', async (direction) => {
    const h = await rig([placement()]);
    if (direction === 'redo') await h.asset.undo();
    const before = h.doc.captureHistory();
    const root = h.root;
    const fail = new Error('load failed');
    h.asset.setReprojectTree(async () => { throw fail; });
    await expect(h.asset[direction]()).rejects.toBe(fail);
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.root).toBe(root);
    expect(h.doc.projectionStale).toBe(false);
  });

  it.each([
    ['undo', 'reload'], ['redo', 'reload'], ['undo', 'replay'], ['redo', 'replay'],
  ] as const)('(c) %s/%s: a throw AFTER the tree is replaced re-projects the full history; log and tree agree', async (direction, stage) => {
    const h = await rig([field(), placement()]);
    if (direction === 'redo') await h.asset.undo();
    const before = h.doc.captureHistory();
    const fail = new Error(`${stage} failed`);
    let calls = 0;
    h.asset.setReprojectTree(async (context) => {
      await h.reload(context);
      if (++calls === 1 && stage === 'reload') throw fail;
    });
    if (stage === 'replay') vi.spyOn(h.doc.executor, 'applyForward').mockRejectedValueOnce(fail);
    await expect(h.asset[direction]()).rejects.toBe(fail);
    expect(calls).toBe(2);
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.registry.getNodeByAddress(PLACEMENT_ID) !== null).toBe(direction === 'undo');
    expect(h.doc.projectionStale).toBe(false);
    expectIndexMatchesTree(h);
  });

  it.each(['undo', 'redo'] as const)('(d) %s: re-projection also fails: Problems undo-recompose-failed, document stale, error to caller', async (direction) => {
    const h = await rig([placement()]);
    if (direction === 'redo') await h.asset.undo();
    const before = h.doc.captureHistory();
    const fail = new Error('arena rebuild failed');
    h.asset.setReprojectTree(async (context) => { await h.reload(context); throw fail; });
    await expect(h.asset[direction]()).rejects.toBe(fail);
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.doc.projectionStale).toBe(true);
    expect(getProblems()).toEqual([expect.objectContaining({ code: 'undo-recompose-failed', severity: 'error' })]);
  });

  it.each(['undo', 'redo'] as const)('(f) %s: superseded mid-replay restores the history, nothing moves between stacks', async (direction) => {
    const h = await rig([field(), placement()]);
    if (direction === 'redo') await h.asset.undo();
    const before = h.doc.captureHistory();
    h.asset.setReprojectTree(async (context) => {
      await h.reload(context);
      return { replayGate: { needsWait: () => true, wait: async () => false } };
    });
    await h.asset[direction]();
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.doc.projectionStale).toBe(false);
  });

  it.each(['undo', 'redo'] as const)('%s: a superseded reload restores the history without loading over the new document', async (direction) => {
    const h = await rig([placement()]);
    if (direction === 'redo') await h.asset.undo();
    const before = h.doc.captureHistory();
    const superseded = new Error('another document owns the viewer');
    superseded.name = 'LoadAbortedError';
    const reload = vi.fn(async () => { throw superseded; });
    h.asset.setReprojectTree(reload);
    await h.asset[direction]();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(h.doc.captureHistory()).toEqual(before);
  });

  it('(g) announce happens only after replayPendingLocked', async () => {
    const h = await rig([placement()]);
    const pending = deferred();
    const started = deferred();
    vi.spyOn(h.doc, 'replayPendingLocked').mockImplementation(async () => { started.resolve(); await pending.promise; });
    const history = vi.fn();
    const commit = vi.fn();
    h.doc.onHistoryChange(history);
    h.doc.attachCommitHook(commit);
    const running = h.asset.undo();
    await started.promise;
    expect(history).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    pending.resolve();
    await running;
    expect(history).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('(h) a non-empty pending tail replayed after undo stays in history AND draft', async () => {
    const h = await rig([placement()]);
    const tail = field();
    h.doc.restoreHistory({ ...h.doc.captureHistory(), pendingReplay: [tail] });
    const events: RvOp[][] = [];
    h.doc.onHistoryChange(() => { events.push([...h.doc.ops]); });
    await h.asset.undo();
    expect(h.doc.ops).toEqual([tail]);
    expect(h.doc.pendingReplayOps).toEqual([]);
    expect(events).toEqual([[tail]]);
    expect((await loadDocumentDraft(h.asset.draftFrame))?.ops).toEqual([tail]);
  });

  it('(i) failure after the pending replay restores history including the pending buffer', async () => {
    const h = await rig([placement()]);
    const tail = field();
    h.doc.restoreHistory({ ...h.doc.captureHistory(), pendingReplay: [tail] });
    const before = h.doc.captureHistory();
    const replayPending = h.doc.replayPendingLocked.bind(h.doc);
    const history = vi.fn();
    h.doc.onHistoryChange(history);
    const fail = new Error('pending replay end failed');
    vi.spyOn(h.doc, 'replayPendingLocked').mockImplementation(async (...args) => {
      await replayPending(...args);
      throw fail;
    });
    await expect(h.asset.undo()).rejects.toBe(fail);
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.doc.pendingReplayOps).toEqual([tail]);
    expect(history).not.toHaveBeenCalled();
    expect((await loadDocumentDraft(h.asset.draftFrame))?.ops).toEqual(before.ops.concat(tail));
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).not.toBeNull();
  });
});

describe('plan-2343: final draft only (§9.4)', () => {
  it('a debounce armed before the undo does not write the provisional log; exactly one draft of the final state', async () => {
    const h = await rig([field()]);
    vi.useFakeTimers();
    await h.doc.applyOp(placement());
    const writeNow = vi.spyOn(RvDraftAutosave.prototype, 'writeNow');
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    const started = deferred();
    const finish = deferred();
    h.asset.setReprojectTree(async (context) => {
      expect(h.asset.isAutosaveSuspended).toBe(true);
      await h.reload(context);
      started.resolve();
      await finish.promise;
    });
    const undo = h.asset.undo();
    await started.promise;
    await vi.advanceTimersByTimeAsync(DRAFT_AUTOSAVE_DELAY_MS + 1);
    expect(await loadDocumentDraft(h.asset.draftFrame)).toBeNull();
    expect(writeNow).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    finish.resolve();
    await undo;
    expect(writeNow).toHaveBeenCalledTimes(1);
    expect((await loadDocumentDraft(h.asset.draftFrame))?.ops).toEqual(h.doc.ops);
    expect(h.asset.isAutosaveSuspended).toBe(false);
    await vi.advanceTimersByTimeAsync(DRAFT_AUTOSAVE_DELAY_MS + 1);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('after a failed undo the draft holds the restored (full) history', async () => {
    const h = await rig([field(), placement()]);
    const before = h.doc.captureHistory();
    h.asset.setReprojectTree(async () => { throw new Error('load failed'); });
    const writeNow = vi.spyOn(RvDraftAutosave.prototype, 'writeNow');
    await expect(h.asset.undo()).rejects.toThrow('load failed');
    expect(writeNow).toHaveBeenCalledTimes(1);
    expect((await loadDocumentDraft(h.asset.draftFrame))?.ops).toEqual(before.ops);
    expect(h.asset.isAutosaveSuspended).toBe(false);
  });

  it('(c) a blocked first write plus a queued second write settle before the history move', async () => {
    const h = await rig([field(), placement()]);
    const first = deferred();
    const second = deferred();
    const started = [deferred(), deferred()] as const;
    const holds = [first, second] as const;
    let writes = 0;
    const originalTransaction = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase, ...args: Parameters<IDBDatabase['transaction']>
    ) {
      const tx = originalTransaction.apply(this, args);
      const [, mode] = args;
      if (mode === 'readwrite' && writes < holds.length) {
        const index = writes++;
        // Use real storage; delay delivery of completion to the writer so its
        // next queued write still reads the document at the dangerous moment.
        Object.defineProperty(tx, 'oncomplete', {
          set(handler: ((this: IDBTransaction, event: Event) => void) | null) {
            tx.addEventListener('complete', (event) => {
              started[index].resolve();
              void holds[index].promise.then(() => { handler?.call(tx, event); });
            });
          },
        });
      }
      return tx;
    });
    const settled = vi.spyOn(RvDraftAutosave.prototype, 'settled');
    const before = h.doc.captureHistory();
    const firstWrite = h.asset.flushDraft();
    await started[0].promise;
    const secondWrite = h.asset.flushDraft();
    const undo = h.asset.undo();
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.reload).not.toHaveBeenCalled();
    first.resolve();
    await started[1].promise;
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.reload).not.toHaveBeenCalled();
    second.resolve();
    await Promise.all([firstWrite, secondWrite, undo]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect((await loadDocumentDraft(h.asset.draftFrame))?.ops).toEqual(h.doc.ops);
  });
});

it('undo of a non-projected op after descend+back still re-projects correctly (§9.7)', async () => {
  const op = placement();
  const h = await rig([op]);
  const stack = new RvDocumentStack({ viewer: { isolateNodes() {}, exitIsolate() {} }, projectId: null });
  stack.pushRoot({ doc: h.asset, assetId: 'line', name: 'Line' });
  const child = scratchAssetDocument(h.viewer, 'Belt');
  const controller = new RvDescendController(stack, {
    openChild: async () => ({ doc: child, name: 'Belt', isolatedRoots: [] }),
    reloadFrame: async () => { await h.reload(); return { isolatedRoots: [] }; },
  });
  await controller.descend(h.registry.getNodeByAddress(PLACEMENT_ID)!);
  expect((await controller.back()).status).toBe('ok');
  await h.asset.undo();
  expect(h.registry.getNodeByAddress(PLACEMENT_ID)).toBeNull();
  expect(h.doc.ops).toEqual([]);
  expect(h.doc.captureHistory().redoOps).toEqual([op]);
});

describe('plan-2343: camera start position outside the tree (§9.5)', () => {
  it('(a) pre-existing P0 only in setCamera.prev: undo restores P0, not the base camera and not "cleared"', async () => {
    const h = await rig([cam(P1, P0)]);
    saveStartPos(KEY, P1);
    await h.asset.undo();
    expect(loadStartPos(KEY)).toMatchObject(P0);
    await h.asset.redo();
    expect(loadStartPos(KEY)).toMatchObject(P1);
  });

  it('(b) composite with two setCamera children: undo restores the first prev, redo the last preset', async () => {
    const h = await rig([composite(cam(P1, P0), placement(), cam(P2, P1))]);
    saveStartPos(KEY, P2);
    await h.asset.undo();
    expect(loadStartPos(KEY)).toMatchObject(P0);
    await h.asset.redo();
    expect(loadStartPos(KEY)).toMatchObject(P2);
  });

  it('(c) explicit clear (preset null) undone and redone keeps "cleared" distinct from "no op"', async () => {
    const h = await rig([cam(null, P0)]);
    await h.asset.undo();
    expect(loadStartPos(KEY)).toMatchObject(P0);
    await h.asset.redo();
    expect(hasStartPos(KEY)).toBe(false);
  });

  it('(d) after reproject the real saveCurrentCameraAsStart records prev under the document key', async () => {
    const h = await rig([cam(P1, P0)]);
    saveStartPos(KEY, P1);
    await h.asset.undo();
    setSceneStore(storeOf(h.doc));
    expect(await saveCurrentCameraAsStart(h.viewer)).toBe('ok');
    const newest = h.doc.ops[h.doc.ops.length - 1];
    expect(newest.kind).toBe('setCamera');
    if (newest.kind !== 'setCamera') throw new Error('unreachable');
    expect(newest.prev).toMatchObject(P0);
    expect(loadStartPos(KEY)).toMatchObject({ px: 1, py: 2, pz: 3 });
  });

  it('(e) ordinary scene undo (unbound) of setCamera unchanged', async () => {
    const viewer = { currentModelUrl: 'project://line.glb', signalStore: null } as unknown as RVViewer;
    const doc = new RvDocument({ id: `doc_plain_${++seq}`, name: 'Plain', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
    disposables.push(() => doc.dispose());
    saveStartPos(KEY, P0);
    await doc.applyOp(cam(P1, P0));
    expect(loadStartPos(KEY)).toMatchObject(P1);
    await doc.undo();
    expect(loadStartPos(KEY)).toMatchObject(P0);
    await doc.redo();
    expect(loadStartPos(KEY)).toMatchObject(P1);
  });

  it.each(['undo', 'redo'] as const)('(f) %s: hook throws in the second child of a composite: first child compensated, history rolled back', async (direction) => {
    const h = await rig([composite(cam(P1, P0), placement(), cam(P2, P1))]);
    saveStartPos(KEY, P2);
    if (direction === 'redo') await h.asset.undo();
    const stored = loadStartPos(KEY);
    const before = h.doc.captureHistory();
    const setItem = Storage.prototype.setItem;
    let writes = 0;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === `rv-camera-start:${KEY}` && ++writes === 2) throw new DOMException('QuotaExceededError');
      return setItem.call(this, k, v);
    });
    await expect(h.asset[direction]()).rejects.toThrow(/could not be stored/);
    expect(writes).toBe(3);
    expect(loadStartPos(KEY)).toEqual(stored);
    expect(h.doc.captureHistory()).toEqual(before);
    expect(h.doc.projectionStale).toBe(false);
  });
});

describe('plan-2343: transition admission at the bound editor (§9.5g, §9.6f)', () => {
  function descending(h: Awaited<ReturnType<typeof rig>>) {
    const loading = deferred();
    const opened = deferred();
    const stack = new RvDocumentStack({ viewer: { isolateNodes() {}, exitIsolate() {} }, projectId: null });
    stack.pushRoot({ doc: h.asset, assetId: 'line', name: 'Line' });
    const child = scratchAssetDocument(h.viewer, 'Belt');
    disposables.push(() => child.dispose());
    const controller = new RvDescendController(stack, {
      openChild: async () => { opened.resolve(); await loading.promise; return { doc: child, name: 'Belt', isolatedRoots: [] }; },
      reloadFrame: async () => ({ isolatedRoots: [] }),
    });
    const running = controller.descend(h.registry.getNodeByAddress(PLACEMENT_ID)!);
    return { running, opened: opened.promise, finish: () => loading.resolve() };
  }

  it.each(['undo', 'redo'] as const)('(f) bound AssetDocument.%s during a delayed descend: refused, no reload, history unchanged', async (direction) => {
    const h = await rig([placement(), cam(P1, P0)]);
    if (direction === 'redo') await h.asset.undo();
    h.reload.mockClear();
    const before = h.doc.captureHistory();
    const d = descending(h);
    await d.opened;
    await expect(h.asset[direction]()).rejects.toBeInstanceOf(RvDocumentTransitionError);
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.doc.captureHistory()).toEqual(before);
    d.finish();
    await d.running;
  });

  it('(g) save/clear during descend is refused and leaves localStorage untouched; delayed delivery lands on the captured document', async () => {
    const h = await rig([placement()]);
    saveStartPos(KEY, P0);
    setSceneStore(storeOf(h.doc));
    const d = descending(h);
    await d.opened;
    expect(await saveCurrentCameraAsStart(h.viewer)).toBe('refused');
    expect(await clearCurrentCameraStart(h.viewer)).toBe('refused');
    expect(loadStartPos(KEY)).toMatchObject(P0);
    d.finish();
    await d.running;
    // The document is captured at the call: a store swapped before delivery
    // does not receive the op.
    const other = vi.fn(async () => {});
    const delivered = saveCurrentCameraAsStart(h.viewer);
    setSceneStore({ applyPlanned: other } as unknown as SceneStore);
    expect(await delivered).toBe('ok');
    expect(other).not.toHaveBeenCalled();
    expect(h.doc.ops[h.doc.ops.length - 1].kind).toBe('setCamera');
  });
});

describe('plan-2330 Teil 2 on plan-2343: setSceneSetting in the bound editor (T1/T2)', () => {
  const step = (value: number | null, prev: number | null): RvPrimitiveOp => ({
    ...head(), kind: 'setSceneSetting', field: 'fixedTimeStepHz', value, prev,
  } as RvPrimitiveOp);

  it('T1: composite [setSceneSetting, addPlacement] — undo takes both back, redo brings both, root == log', async () => {
    const mixed = composite(step(500, null), placement());
    const h = await rig([mixed]);
    expect(storedSimStepHz(h.root)).toBe(500);
    await h.asset.undo();
    expect(h.bakeBytes.mock.results[0].value.sceneSettings).toEqual({});
    expect(storedSimStepHz(h.root)).toBeUndefined();
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).toBeNull();
    expect(h.doc.ops).toEqual([]);
    await h.asset.redo();
    expect(storedSimStepHz(h.root)).toBe(500);
    expect(h.registry.getNodeByAddress(PLACEMENT_ID)).not.toBeNull();
    expect(h.doc.ops).toEqual([mixed]);
    expectIndexMatchesTree(h);
  });

  it('T2: a setSceneSetting during a delayed descend is refused and lands in no log', async () => {
    const h = await rig([placement()]);
    const loading = deferred();
    const opened = deferred();
    const stack = new RvDocumentStack({ viewer: { isolateNodes() {}, exitIsolate() {} }, projectId: null });
    stack.pushRoot({ doc: h.asset, assetId: 'line', name: 'Line' });
    const child = scratchAssetDocument(h.viewer, 'Belt');
    disposables.push(() => child.dispose());
    const controller = new RvDescendController(stack, {
      openChild: async () => { opened.resolve(); await loading.promise; return { doc: child, name: 'Belt', isolatedRoots: [] }; },
      reloadFrame: async () => ({ isolatedRoots: [] }),
    });
    const before = h.doc.captureHistory();
    const running = controller.descend(h.registry.getNodeByAddress(PLACEMENT_ID)!);
    await opened.promise;
    await expect(h.doc.applyOp(step(500, null))).rejects.toBeInstanceOf(RvDocumentTransitionError);
    loading.resolve();
    await running;
    expect(h.doc.captureHistory()).toEqual(before);
    expect(child.document.ops).toEqual([]);
    expect(storedSimStepHz(h.root)).toBeUndefined();
  });
});

describe('plan-2343: Codex review fixes', () => {
  it('a pending tail superseded during its wait: the undo does not commit, the hook write is taken back', async () => {
    const op = cam(P1, P0);
    const h = await rig([placement(), op]);
    saveStartPos(KEY, P1);
    const tail = field();
    h.doc.restoreHistory({ ...h.doc.captureHistory(), pendingReplay: [tail] });
    const before = h.doc.captureHistory();
    h.asset.setReprojectTree(async (context) => {
      await h.reload(context);
      return { replayGate: { needsWait: (o: RvOp) => o.id === tail.id, wait: async () => false } };
    });
    const history = vi.fn();
    h.doc.onHistoryChange(history);
    await h.asset.undo();
    expect(h.doc.captureHistory()).toEqual(before);
    expect(history).not.toHaveBeenCalled();
    expect(loadStartPos(KEY)).toMatchObject(P1);
  });

  it('the hook runs before the pending tail: a pending setCamera after the undone one wins', async () => {
    const a = cam(P1, P0);
    const b = cam(P2, P1);
    const h = await rig([placement(), a]);
    saveStartPos(KEY, P1);
    h.doc.restoreHistory({ ...h.doc.captureHistory(), pendingReplay: [b] });
    await h.asset.undo();
    expect(h.doc.ops[h.doc.ops.length - 1]).toEqual(b);
    expect(loadStartPos(KEY)).toMatchObject(P2);
  });

  it('the start view records prev in its queue slot, after the ops queued before it', async () => {
    const h = await rig([placement()]);
    saveStartPos(KEY, P0);
    setSceneStore(storeOf(h.doc));
    const hold = deferred();
    const blocker = h.doc.runExclusive(async () => { await hold.promise; saveStartPos(KEY, P2); });
    const saving = saveCurrentCameraAsStart(h.viewer);
    hold.resolve();
    await blocker;
    expect(await saving).toBe('ok');
    const newest = h.doc.ops[h.doc.ops.length - 1];
    if (newest.kind !== 'setCamera') throw new Error('expected setCamera');
    expect(newest.prev).toMatchObject(P2);
  });
});

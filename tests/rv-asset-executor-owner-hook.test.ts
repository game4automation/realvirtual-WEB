// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2621 (residual risk R-2599-1) — the owner stamp of plan-2599 reaches the
 * asset executor: every primitive the ASSET executor runs in a scene document is
 * announced immediately before its own forward, composites included, instead of
 * all primitives of an asset-routed unit being announced up front.
 *
 * Real: `RvDocument` with the production resolver (`resolvePlacementOwner`) as its
 * stamping hook, the production routing (`RvUnifiedExecutor`), a real
 * `AssetExecutorContext`, a real `NodeRegistry` (spike-610 fixture), `AssetDocument`
 * for the editor takeover (`adopt`) and the newly constructed asset document.
 *
 * The regression (section 9, first case) is RED on 5336e28bc: there the unified
 * executor announced `[rename G→G2, rename H→G, setField G/W/Family]` before the
 * composite ran, so the field edit was resolved against the tree in which
 * `Layout/G/W` was still A.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { makeSpikeViewer, op, ref, HOLDER } from './helpers/spike-610-ref-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor, type RvDocumentMode } from '../src/core/ops/rv-unified-executors';
import {
  AssetExecutorContext, MergeMeshUnappliedError, ReferenceRebindError, SeparateMeshUnappliedError,
} from '../src/core/editor/rv-asset-executors';
import { AssetDocument } from '../src/core/editor/rv-asset-document';
import { sceneDocumentBase } from '../src/core/editor/active-asset-store';
import { CadGeometryUnavailableError } from '../src/core/import/rv-cad-glb-rebuild';
import { materialise, placementOwnerOf, resolvePlacementOwner } from '../src/core/hmi/scene/rv-scene-edits';
import { makeAssetComposite, type RvAssetOp, type RvAssetPrimitiveOp, type RvOp, type RvPrimitiveOp } from '../src/core/ops/rv-unified-ops';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';

const DRIVE_T = 'realvirtual.Drive';
const T0: [number, number, number] = [0, 0, 0];
const S1: [number, number, number] = [1, 1, 1];
const IDENTITY = { position: T0, quaternion: [0, 0, 0, 1] as [number, number, number, number], scale: S1 };
const FAMILY_A = 'Asset/Layout/G/W/Family';
const FAMILY_B = 'Asset/Layout/H/W/Family';

function record(id: string, label: string): PlacedComponent {
  return { id, catalogId: 'cat:wall', glbUrl: 'blob:wall', label, position: T0, rotation: T0, scale: S1 };
}

/**
 * Asset/Layout/G/W (planner record A) and Asset/Layout/H/W (planner record B),
 * each with a Family child — the setup of the Codex re-check of plan-2599.
 */
function makeWorld(mode: RvDocumentMode = 'asset') {
  const f = makeSpikeViewer();
  const layout = f.add(f.model, 'Layout');
  const g = f.add(layout, 'G');
  const h = f.add(layout, 'H');
  const wa = f.add(g, 'W'); wa.userData._layoutId = 'A';
  const wb = f.add(h, 'W'); wb.userData._layoutId = 'B';
  const familyA = f.add(wa, 'Family');
  const familyB = f.add(wb, 'Family');
  f.register();
  const exec = new AssetExecutorContext(f.viewer);
  const owner = vi.fn((o: RvPrimitiveOp) => resolvePlacementOwner(o, f.registry));
  const doc = new RvDocument({
    id: `scene_2621_${mode}`, name: 'Layout', mode, placementOwnerOf: owner,
    executor: new RvUnifiedExecutor(f.viewer, mode, exec),
  });
  return { ...f, layout, g, h, wa, wb, familyA, familyB, exec, owner, doc };
}
type World = ReturnType<typeof makeWorld>;

const rename = (nodePath: string, name: string, prevName: string) => op({ kind: 'renameNode', nodePath, name, prevName });
const setValues = (nodePath: string, L: number) =>
  op({ kind: 'setField', nodePath, componentType: 'ParametricComponent', fieldName: 'Values', value: { L }, prev: undefined });

/** The sequence of the Codex re-check: B moves into A's old path, then the field edit at that path. */
const renameRenameEdit = (): RvAssetOp => makeAssetComposite('Swap and edit', [
  rename('Asset/Layout/G', 'G2', 'G'),
  rename('Asset/Layout/H', 'G', 'H'),
  setValues(FAMILY_A, 900),
]) as RvAssetOp;

const removeA = (): RvOp => ({
  id: `op_2621_rmA_${Math.random().toString(36).slice(2)}`, ts: Date.now(), schemaV: 1,
  kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'),
} as unknown as RvOp);

const ownersOf = (o: RvOp): Array<string | undefined> => (o.kind === 'composite' ? o.ops : [o]).map(placementOwnerOf);
const valuesOf = (n: Object3D): unknown =>
  ((n.userData.realvirtual ?? {}) as Record<string, Record<string, unknown>>).ParametricComponent?.Values;

/** A's removal is final: B's edit survives the fold, also after a JSON round trip. */
function expectEditSurvivesRemovalOfA(ops: readonly RvOp[]): void {
  const log = [...ops, removeA()];
  const m = materialise(log);
  expect(m.overlay.nodes[FAMILY_A], 'B keeps its field after A is removed').toEqual({ ParametricComponent: { Values: { L: 900 } } });
  const round = materialise(JSON.parse(JSON.stringify(log)) as RvOp[]);
  expect(round.overlay.nodes).toEqual(m.overlay.nodes);
}

// ─── Section 9: regression R-2599-1 ──────────────────────────────────────

describe('plan-2621 R-2599-1 — the asset composite stamps each child when it runs', () => {
  it('asset mode: [rename G→G2, rename H→G, setField G/W/Family] -> the edit is B\'s and survives A\'s removal (RED on 5336e28bc)', async () => {
    const w = makeWorld('asset');
    await w.doc.applyOp(renameRenameEdit());
    expect(w.registry.getNodeExact(FAMILY_A), 'precondition: B now holds A\'s old path').toBe(w.familyB);
    expect(valuesOf(w.familyB)).toEqual({ L: 900 });
    expect(valuesOf(w.familyA)).toBeUndefined();
    expect(w.doc.ops).toHaveLength(1);
    expect(ownersOf(w.doc.ops[0]), 'stamped with the owner of the tree the edit ran against').toEqual([undefined, undefined, 'B']);
    expectEditSurvivesRemovalOfA(w.doc.ops);
  });

  it('scene mode (mixed routing, counter-check): the same sequence was already stamped right and stays so', async () => {
    const w = makeWorld('scene');
    await w.doc.applyOp(renameRenameEdit());
    expect(valuesOf(w.familyB)).toEqual({ L: 900 });
    expect(ownersOf(w.doc.ops[0])).toEqual([undefined, undefined, 'B']);
    expectEditSurvivesRemovalOfA(w.doc.ops);
  });

  it('editor takeover (D3): a scene document adopted by the asset editor keeps its resolver; back in the scene the edit is B\'s', async () => {
    const f = makeWorld('scene');
    const sceneDoc = new RvDocument({
      id: 'scene_2621_bound', name: 'Layout', mode: 'scene', placementOwnerOf: f.owner,
      executor: new RvUnifiedExecutor(f.viewer, 'scene'),
    });
    const bound = new AssetDocument(f.viewer, {
      id: 'asset_2621_bound', name: 'Layout', base: sceneDocumentBase('scene_2621_bound', 'Layout'), adopt: sceneDoc,
    });
    expect(bound.document).toBe(sceneDoc);
    expect(sceneDoc.mode, 'the editor projects the shared document onto asset').toBe('asset');
    await sceneDoc.applyOp(renameRenameEdit());
    expect(ownersOf(sceneDoc.ops[0])).toEqual([undefined, undefined, 'B']);
    expect(valuesOf(f.familyB)).toEqual({ L: 900 });
    // Back to the scene projection: the log and its stamps are what the scene saves.
    bound.dispose();
    sceneDoc.setProjection('scene');
    expect(ownersOf(sceneDoc.ops[0])).toEqual([undefined, undefined, 'B']);
    expectEditSurvivesRemovalOfA(sceneDoc.ops);
  });

  it('a newly constructed asset document (no resolver, D3) records the composite unstamped', async () => {
    const f = makeWorld('asset');
    const doc = scratchAssetDocument(f.viewer);
    await doc.document.applyOp(renameRenameEdit());
    const entry = doc.document.ops[0];
    expect(entry.kind).toBe('composite');
    for (const child of (entry as { ops: RvPrimitiveOp[] }).ops) expect('placementId' in child, child.kind).toBe(false);
    expect(f.owner).not.toHaveBeenCalled();
    doc.dispose();
  });
});

// ─── Section 9: rollback, forward and backward ───────────────────────────

describe('plan-2621 rollback never announces (K6)', () => {
  it('forward: the third child throws -> nothing recorded, the resolver asked only for the three forward children, none from the rollback', async () => {
    const w = makeWorld('asset');
    const children = [
      rename('Asset/Layout/G', 'G2', 'G'),
      rename('Asset/Layout/H', 'G', 'H'),
      op({ kind: 'reparentNode', nodePath: 'Asset/Layout/DoesNotExist', newParentPath: 'Asset/Layout',
        transform: IDENTITY, prevParentPath: 'Asset/Layout', prevIndex: 0, prevTransform: IDENTITY }),
    ];
    await expect(w.doc.applyOp(makeAssetComposite('Fail', children) as RvAssetOp)).rejects.toThrow(/not found/);
    expect(w.doc.ops).toHaveLength(0);
    expect(w.g.name).toBe('G');
    expect(w.h.name).toBe('H');
    expect(w.owner.mock.calls.map(([c]) => c.id)).toEqual(children.map((c) => c.id));
  });

  it('backward: an undo whose inverse throws re-applies without the hook; the entry, its stamps and the state survive', async () => {
    const w = makeWorld('asset');
    await w.doc.applyOp(renameRenameEdit());
    const stamps = ownersOf(w.doc.ops[0]);
    const asked = w.owner.mock.calls.length;
    const exec = w.exec as unknown as { _rename: (...a: unknown[]) => unknown };
    const orig = exec._rename;
    let first = true;
    exec._rename = function (this: unknown, ...a: unknown[]) {
      if (first) { first = false; throw new Error('rename undo boom'); }
      return orig.apply(this, a);
    };
    await expect(w.doc.undo()).rejects.toThrow(/rename undo boom/);
    exec._rename = orig;
    expect(w.owner.mock.calls.length, 'the compensating forward asked nobody').toBe(asked);
    expect(w.doc.ops).toHaveLength(1);
    expect(w.doc.historyHead()).toMatchObject({ undoLen: 1, redoLen: 0 });
    expect(ownersOf(w.doc.ops[0])).toEqual(stamps);
    expect(w.registry.getNodeExact(FAMILY_A)).toBe(w.familyB);
    expect(valuesOf(w.familyB)).toEqual({ L: 900 });
    await w.doc.undo();
    expect(w.g.name).toBe('G');
    expect(w.h.name).toBe('H');
    expect(valuesOf(w.familyB)).toBeUndefined();
    expect(w.owner.mock.calls.length).toBe(asked);
  });

  it('backward: a failing re-bind flush on undo re-applies the marked composite without the hook', async () => {
    const w = makeWorld('asset');
    const axis = w.add(w.wa, 'Axis');
    const aRef = w.add(w.wa, 'A_Ref');
    w.registry.registerNode('Asset/Layout/G/W/Axis', axis);
    w.registry.registerNode('Asset/Layout/G/W/A_Ref', aRef);
    const drive = w.drive(axis);
    const holder = w.component(aRef, HOLDER, { DriveA: ref('Axis', DRIVE_T) }) as Record<string, unknown> & { reapplyConfig?: () => void };
    let armed = false;
    holder.reapplyConfig = () => { if (armed) throw new Error('reapply boom'); };
    await w.doc.applyOp(makeAssetComposite('Rename', [
      rename('Asset/Layout/G/W/Axis', 'AxisB', 'Axis'),
      op({ kind: 'setField', nodePath: 'Asset/Layout/G/W/A_Ref', componentType: HOLDER, fieldName: 'DriveA',
        value: ref('AxisB', DRIVE_T), prev: ref('Axis', DRIVE_T) }),
    ], { referenceRewrite: true }) as RvAssetOp);
    expect(ownersOf(w.doc.ops[0])).toEqual(['A', 'A']);
    const asked = w.owner.mock.calls.length;
    armed = true;
    await expect(w.doc.undo()).rejects.toBeInstanceOf(ReferenceRebindError);
    armed = false;
    expect(w.owner.mock.calls.length).toBe(asked);
    expect(w.doc.ops).toHaveLength(1);
    expect(w.doc.historyHead()).toMatchObject({ undoLen: 1, redoLen: 0 });
    expect(ownersOf(w.doc.ops[0])).toEqual(['A', 'A']);
    expect(axis.name).toBe('AxisB');
    expect(holder.DriveA).toBe(drive);
  });
});

// ─── Section 9: collected failures (D4) ──────────────────────────────────

describe('plan-2621 D4 — a collected failure keeps the stamp captured before it', () => {
  type Patchable = Record<string, (...a: unknown[]) => unknown>;
  const cases: Array<{
    name: string;
    method: string;
    step: () => RvAssetPrimitiveOp;
    fail: (o: RvAssetPrimitiveOp) => Error;
    take: (e: AssetExecutorContext) => unknown[];
  }> = [
    {
      name: 'missing CAD geometry', method: '_importCadForward',
      step: () => op({ kind: 'importCad', rootPath: 'Asset/Layout/G/W/Cad',
        cadlink: { File: 'part.step', Sha256: '0123456789abcdef0123456789abcdef' }, transform: IDENTITY } as never),
      fail: (o) => new CadGeometryUnavailableError((o as unknown as { cadlink: never }).cadlink),
      take: (e) => e.takeMissingCadGeometry(),
    },
    {
      name: 'separate not reproducible', method: '_separateMeshForward',
      step: () => op({ kind: 'separateMesh', sourcePath: 'Asset/Layout/G/W/Family', mode: 'groups', weldThreshold: 0,
        childNames: ['Part_0', 'Part_1'] } as never),
      fail: (o) => new SeparateMeshUnappliedError('Asset/Layout/G/W/Family', 'source mesh missing', o.id),
      take: (e) => e.takeUnappliedSeparations(),
    },
    {
      name: 'merge not reproducible', method: '_mergeMeshForward',
      step: () => op({ kind: 'mergeMesh', rootPath: 'Asset/Layout/G/W/Family', sourcePaths: [], sourceSignatures: [],
        outputs: [], kept: [] } as never),
      fail: (o) => new MergeMeshUnappliedError('Asset/Layout/G/W/Family', 'sources diverged', o.id),
      take: (e) => e.takeUnappliedMerges(),
    },
  ];

  const patch = (exec: AssetExecutorContext, c: (typeof cases)[number]) => {
    (exec as unknown as Patchable)[c.method] = (o: unknown) => { throw c.fail(o as RvAssetPrimitiveOp); };
  };

  it.each(cases)('$name: stamp as captured, geometry unchanged, the next op runs, diagnosis kept, replay asks nobody', async (c) => {
    const w = makeWorld('asset');
    patch(w.exec, c);
    const nodesBefore = w.model.children.length + w.wa.children.length;
    await w.doc.applyOp(makeAssetComposite('Collected', [c.step(), setValues(FAMILY_A, 5)]) as RvAssetOp);
    expect(w.doc.ops).toHaveLength(1);
    expect(ownersOf(w.doc.ops[0]), 'the failed step keeps the stamp captured before it ran').toEqual(['A', 'A']);
    expect(w.model.children.length + w.wa.children.length, 'geometry unchanged').toBe(nodesBefore);
    expect(valuesOf(w.familyA), 'the following op still ran').toEqual({ L: 5 });
    expect(c.take(w.exec), 'the diagnosis is collected').toHaveLength(1);

    const fresh = makeWorld('asset');
    patch(fresh.exec, c);
    await fresh.doc.replayOps(JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[]);
    expect(fresh.owner).not.toHaveBeenCalled();
    expect(ownersOf(fresh.doc.ops[0])).toEqual(['A', 'A']);
  });
});

// ─── Section 9: hook boundaries ──────────────────────────────────────────

describe('plan-2621 hook boundaries in the asset executor', () => {
  /** Wraps the private per-primitive forward so the trace shows hook and execution interleaved. */
  function traced(w: World) {
    const trace: string[] = [];
    const exec = w.exec as unknown as { _forward: (o: RvAssetPrimitiveOp) => Promise<void> };
    const orig = exec._forward;
    exec._forward = function (this: unknown, o: RvAssetPrimitiveOp) { trace.push(`run:${o.id}`); return orig.call(this, o); };
    const hook = (o: RvPrimitiveOp): void => { trace.push(`hook:${o.id}`); };
    return { trace, hook };
  }

  it('nested composite: every primitive announced immediately before its own forward, in execution order', async () => {
    const w = makeWorld('asset');
    const { trace, hook } = traced(w);
    const a = rename('Asset/Layout/G', 'G2', 'G');
    const b = rename('Asset/Layout/H', 'G', 'H');
    const c = setValues(FAMILY_A, 1);
    const inner = makeAssetComposite('Inner', [b, c]);
    const outer = makeAssetComposite('Outer', [a, inner as unknown as RvAssetPrimitiveOp]) as RvAssetOp;
    await w.exec.applyForward(outer, hook);
    expect(trace).toEqual([`hook:${a.id}`, `run:${a.id}`, `hook:${b.id}`, `run:${b.id}`, `hook:${c.id}`, `run:${c.id}`]);
  });

  it('reference-rewrite range in the middle: the range boundaries do not change the per-child order', async () => {
    const w = makeWorld('asset');
    const axis = w.add(w.wb, 'Axis');
    const bRef = w.add(w.wb, 'B_Ref');
    w.registry.registerNode('Asset/Layout/H/W/Axis', axis);
    w.registry.registerNode('Asset/Layout/H/W/B_Ref', bRef);
    const drive = w.drive(axis);
    const holder = w.component(bRef, HOLDER, { DriveA: ref('Axis', DRIVE_T) });
    const { trace, hook } = traced(w);
    const steps = [
      setValues(FAMILY_A, 1),
      rename('Asset/Layout/H/W/Axis', 'AxisB', 'Axis'),
      op({ kind: 'setField', nodePath: 'Asset/Layout/H/W/B_Ref', componentType: HOLDER, fieldName: 'DriveA',
        value: ref('AxisB', DRIVE_T), prev: ref('Axis', DRIVE_T) }),
      setValues(FAMILY_B, 2),
    ];
    const marked = makeAssetComposite('Mixed', steps, { referenceRewriteRanges: [[1, 3]] }) as RvAssetOp;
    await w.exec.applyForward(marked, hook);
    expect(trace).toEqual(steps.flatMap((s) => [`hook:${s.id}`, `run:${s.id}`]));
    expect(holder.DriveA).toBe(drive);
  });

  it('socket-leaf rejection comes before the first hook (asset executor and unified routing)', async () => {
    const w = makeWorld('asset');
    const hook = vi.fn();
    const bad = makeAssetComposite('Socket', [
      setValues(FAMILY_A, 1),
      op({ kind: 'addComponent', nodePath: 'Asset/Layout/G/W', componentType: 'AssetSocket' } as never),
    ]) as RvAssetOp;
    await expect(w.exec.applyForward(bad, hook)).rejects.toThrow(/AssetSocket|leaf/i);
    await expect(new RvUnifiedExecutor(w.viewer, 'asset', w.exec).applyForward(bad, hook)).rejects.toThrow(/AssetSocket|leaf/i);
    expect(hook).not.toHaveBeenCalled();
    expect(valuesOf(w.familyA)).toBeUndefined();
    await expect(w.doc.applyOp(bad)).rejects.toThrow(/AssetSocket|leaf/i);
    expect(w.owner).not.toHaveBeenCalled();
    expect(w.doc.ops).toHaveLength(0);
  });

  it('the inverse never takes a hook', async () => {
    const w = makeWorld('asset');
    const hook = vi.fn();
    const c = renameRenameEdit();
    await w.exec.applyForward(c, hook);
    expect(hook).toHaveBeenCalledTimes(3);
    await w.exec.applyInverse(c);
    expect(hook).toHaveBeenCalledTimes(3);
    expect(w.g.name).toBe('G');
  });
});

// ─── Section 9: K6 ───────────────────────────────────────────────────────

describe('plan-2621 K6 — undo, redo, replay and restore never ask the resolver', () => {
  it('asset-routed entries: no resolver call after the forward', async () => {
    const w = makeWorld('asset');
    await w.doc.applyOp(renameRenameEdit());
    const asked = w.owner.mock.calls.length;
    expect(asked).toBe(3);
    const frozen = w.doc.captureHistory();
    await w.doc.undo();
    await w.doc.redo();
    w.doc.restoreHistory(frozen);
    const fresh = makeWorld('asset');
    await fresh.doc.replayOps(JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[]);
    expect(w.owner.mock.calls.length).toBe(asked);
    expect(fresh.owner).not.toHaveBeenCalled();
    expect(ownersOf(fresh.doc.ops[0])).toEqual([undefined, undefined, 'B']);
    expect(valuesOf(fresh.familyB)).toEqual({ L: 900 });
  });
});

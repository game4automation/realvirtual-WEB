// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 Phase 1 — the transform-commit participant in the document core,
 * against the REAL unified executor in the scene lineage (9.1, 9.2, 9.4 and the
 * gate findings R1/S1 atomicity, R5 rechecks, R6 target world, R9 refusal).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Matrix4, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import type { RvOp, RvPrimitiveOp, RvScenePrimitiveOp, RvTransformNodeOp } from '../src/core/ops/rv-unified-ops';
import { sceneForwardStrict } from '../src/core/ops/rv-transform-commit-apply';
import type { RvExecutor } from '../src/core/ops/rv-unified-executors';

/** The S1 test seam: replace the strict apply of one primitive. */
const seam = (ex: RvExecutor, fn: (op: RvPrimitiveOp) => Promise<void>) => { ex.forwardStrict = fn; };
import { declareTransformCommit, registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import type { TransformCommitContext } from '../src/core/engine/rv-transform-commit-types';
import type { RVViewer } from '../src/core/rv-viewer';

const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); vi.restoreAllMocks(); });

let seq = 0;
const h = () => ({ id: `op_t_${++seq}`, ts: Date.now(), schemaV: 1 as const });
const move = (nodePath: string, x: number, prevX = 0): RvTransformNodeOp => ({
  ...h(), kind: 'transformNode', nodePath,
  transform: { position: [x, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [prevX, 0, 0], quaternion: [0, 0, 0, 1] },
});

function world() {
  const scene = new Scene();
  const root = new Group(); root.name = 'Cell'; scene.add(root);
  const make = (name: string, extras?: Record<string, unknown>) => {
    const n = new Object3D(); n.name = name; if (extras) n.userData.realvirtual = extras; root.add(n); return n;
  };
  const p = make('P', { TestPoint: { Value: 1 } });
  const q = make('Q', { TestPoint: { Value: 1 } });
  const plain = make('Plain');
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const ensure = vi.fn(async () => {});
  const viewer = {
    scene, registry, currentModelRoot: root, signalStore: new SignalStore(), documentOpenId: 'doc-1', _loadGeneration: 0,
    features: { ensure }, markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {},
  } as unknown as RVViewer;
  const executor = new RvUnifiedExecutor(viewer, 'scene');
  const doc = new RvDocument({ id: 'd', name: 'D', mode: 'scene', executor });
  cleanup.push(() => doc.dispose());
  const path = (n: Object3D) => NodeRegistry.computeNodePath(n);
  const value = (n: Object3D) => (n.userData.realvirtual?.TestPoint as { Value?: unknown } | undefined)?.Value;
  return { scene, root, p, q, plain, registry, viewer, executor, doc, ensure, path, value };
}

/** The participant: Value = round(target world x in mm); counts calls. */
function participate(opts: { throwOn?: string; extra?: (ctx: TransformCommitContext) => RvPrimitiveOp[] } = {}) {
  const calls: TransformCommitContext[] = [];
  const off = registerTransformCommitParticipant('TestPoint', {
    expand(ctx) {
      calls.push(ctx);
      if (opts.throwOn === ctx.path) throw new Error('participant refused');
      const raw = ctx.node.userData.realvirtual.TestPoint as Record<string, unknown>;
      return [{ ...h(), kind: 'setField', nodePath: ctx.path, componentType: 'TestPoint', fieldName: 'Value',
        value: Math.round(ctx.targetWorld.elements[12] * 1000), prev: raw.Value }, ...(opts.extra?.(ctx) ?? [])];
    },
  });
  cleanup.push(off);
  return calls;
}

describe('9.1 one step, values recorded, participant only on new edits', () => {
  it('records transform + participant ops as ONE composite; undo/redo/replay never call it', async () => {
    const w = world(); const calls = participate();
    await w.doc.applyOp(move(w.path(w.p), 0.25));
    expect(calls).toHaveLength(1);
    expect(w.doc.ops).toHaveLength(1);
    expect(w.doc.ops[0]).toMatchObject({ kind: 'composite', label: 'Move P',
      ops: [{ kind: 'transformNode' }, { kind: 'setField', fieldName: 'Value', value: 250, prev: 1 }] });
    expect(w.p.position.x).toBe(0.25); expect(w.value(w.p)).toBe(250);
    await w.doc.undo(); expect(w.p.position.x).toBe(0); expect(w.value(w.p)).toBe(1);
    await w.doc.redo(); expect(w.p.position.x).toBe(0.25); expect(w.value(w.p)).toBe(250);
    const log = JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[];
    await w.doc.undo();
    const fresh = new RvDocument({ id: 'd2', name: 'D2', mode: 'scene', executor: w.executor });
    cleanup.push(() => fresh.dispose());
    await fresh.replayOps(log);
    expect(w.p.position.x).toBe(0.25); expect(w.value(w.p)).toBe(250);
    expect(calls).toHaveLength(1);
  });

  it('a node without a participating component keeps the plain op (and its coalescing)', async () => {
    const w = world(); const calls = participate();
    await w.doc.applyOp(move(w.path(w.plain), 0.1));
    expect(calls).toHaveLength(0);
    expect(w.doc.ops[0].kind).toBe('transformNode');
  });

  it('applyPlanned expands as well', async () => {
    const w = world(); const calls = participate();
    await w.doc.applyPlanned(() => ({ op: move(w.path(w.p), 0.4), result: null }));
    expect(calls).toHaveLength(1); expect(w.doc.ops[0].kind).toBe('composite'); expect(w.value(w.p)).toBe(400);
  });
});

describe('9.2 failures leave nothing behind', () => {
  it('expand throws: nothing applied, no history entry', async () => {
    const w = world(); participate({ throwOn: 'Cell/P' });
    await expect(w.doc.applyOp(move(w.path(w.p), 0.5))).rejects.toThrow('participant refused');
    expect(w.p.position.x).toBe(0); expect(w.value(w.p)).toBe(1); expect(w.doc.ops).toHaveLength(0);
  });

  it('multi selection: the second participant throws, the whole transaction rolls back', async () => {
    const w = world(); participate({ throwOn: 'Cell/Q' });
    await expect(w.doc.withTransaction('Transform 2 objects', async () => {
      await w.doc.applyOp(move(w.path(w.p), 0.5));
      await w.doc.applyOp(move(w.path(w.q), 0.6));
    })).rejects.toThrow('participant refused');
    expect(w.p.position.x).toBe(0); expect(w.value(w.p)).toBe(1); expect(w.q.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });

  it('re-entrancy: an applyOp from inside expand is refused', async () => {
    const w = world();
    let inner: Promise<void> | null = null;
    cleanup.push(registerTransformCommitParticipant('TestPoint', {
      expand: () => { inner = w.doc.applyOp(move(w.path(w.plain), 9)); return []; },
    }));
    await w.doc.applyOp(move(w.path(w.p), 0.1));
    await expect(inner!).rejects.toThrow('must not apply ops');
    expect(w.plain.position.x).toBe(0);
  });

  it('the complete step runs through the op guards before anything applies', async () => {
    const w = world(); participate();
    cleanup.push(w.doc.addOpGuard(op => {
      const children = op.kind === 'composite' ? op.ops : [op];
      return children.some(c => c.kind === 'setField' && c.componentType === 'TestPoint') ? new Error('guard refused') : null;
    }));
    await expect(w.doc.applyOp(move(w.path(w.p), 0.5))).rejects.toThrow('guard refused');
    expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });
});

describe('S1 strict, atomic apply with compensation', () => {
  it.each(['before', 'after'] as const)('a child failing %s its write leaves extras, pose and history untouched', async when => {
    const w = world(); participate();
    const strict = (op: RvPrimitiveOp) => sceneForwardStrict(w.viewer, op as RvScenePrimitiveOp);
    seam(w.executor, async (op) => {
      const field = op.kind === 'setField';
      if (field && when === 'before') throw new Error('child failed');
      await strict(op);
      if (field) throw new Error('child failed');
    });
    await expect(w.doc.applyOp(move(w.path(w.p), 0.5))).rejects.toThrow('child failed');
    expect(w.p.position.x).toBe(0); expect(w.value(w.p)).toBe(1); expect(w.doc.ops).toHaveLength(0);
  });

  it('a node that is not there is a failure in strict mode, and the move is compensated', async () => {
    const w = world();
    participate({ extra: () => [{ ...h(), kind: 'setField', nodePath: 'Cell/Gone', componentType: 'TestPoint', fieldName: 'Value', value: 1, prev: 0 }] });
    await expect(w.doc.applyOp(move(w.path(w.p), 0.5))).rejects.toThrow('node not found: Cell/Gone');
    expect(w.p.position.x).toBe(0); expect(w.value(w.p)).toBe(1); expect(w.doc.ops).toHaveLength(0);
  });

  it('a failing compensation is logged; the original error still surfaces and the rest is compensated', async () => {
    const w = world(); participate();
    const strict = (op: RvPrimitiveOp) => sceneForwardStrict(w.viewer, op as RvScenePrimitiveOp);
    seam(w.executor, async (op) => { await strict(op); if (op.kind === 'setField') throw new Error('child failed'); });
    const inverse = w.executor.applyInverse.bind(w.executor);
    let first = true;
    vi.spyOn(w.executor, 'applyInverse').mockImplementation(async (op) => {
      if (first && op.kind === 'setField') { first = false; throw new Error('restore failed'); }
      await inverse(op);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(w.doc.applyOp(move(w.path(w.p), 0.5))).rejects.toThrow('child failed');
    expect(error).toHaveBeenCalled();
    expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });

  it('a caller composite that moves a participating node is atomic even when nothing is added (R3)', async () => {
    const w = world();
    cleanup.push(registerTransformCommitParticipant('TestPoint', { expand: () => [] }));
    const composite: RvOp = { ...h(), kind: 'composite', label: 'Edit IK waypoint', ops: [move(w.path(w.p), 0.5),
      { ...h(), kind: 'setField', nodePath: 'Cell/Gone', componentType: 'TestPoint', fieldName: 'Value', value: 1, prev: 0 }] };
    await expect(w.doc.applyOp(composite)).rejects.toThrow('node not found');
    expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });
});

describe('R5 the state after an await before the expansion is checked again (participants are synchronous)', () => {
  /** Hold the step in `beforeEdit` — the await every new edit passes before it expands. */
  function gated(w: ReturnType<typeof world>) {
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let entered = false;
    w.executor.beforeEdit = () => { entered = true; return gate; };
    return { release, entered: () => entered };
  }

  it('an edit queued during the wait lands after it, in order', async () => {
    const w = world(); participate(); const g = gated(w);
    const a = w.doc.applyOp(move(w.path(w.p), 0.1));
    const b = w.doc.applyOp(move(w.path(w.plain), 0.2));
    await vi.waitFor(() => expect(g.entered()).toBe(true));
    g.release(); await a; await b;
    expect(w.doc.ops.map(o => o.kind)).toEqual(['composite', 'transformNode']);
  });

  it('a document switch during the wait aborts with nothing applied', async () => {
    const w = world(); const calls = participate(); const g = gated(w);
    const a = w.doc.applyOp(move(w.path(w.p), 0.1));
    await vi.waitFor(() => expect(g.entered()).toBe(true));
    (w.viewer as unknown as { documentOpenId: string }).documentOpenId = 'doc-2'; g.release();
    await expect(a).rejects.toThrow('The editing document changed');
    expect(calls).toHaveLength(0); expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });

  it('an aborted caller signal during the wait aborts with nothing applied', async () => {
    const w = world(); participate(); const g = gated(w); const ac = new AbortController();
    const a = w.doc.applyOp(move(w.path(w.p), 0.1), { signal: ac.signal });
    await vi.waitFor(() => expect(g.entered()).toBe(true));
    ac.abort(new Error('aborted by caller')); g.release();
    await expect(a).rejects.toThrow('aborted by caller');
    expect(w.doc.ops).toHaveLength(0);
  });

  it('a participant that returns a promise is refused by name; nothing applies, the queue moves on', async () => {
    const w = world();
    cleanup.push(registerTransformCommitParticipant('TestPoint', { expand: (() => Promise.resolve([])) as never }));
    await expect(w.doc.applyOp(move(w.path(w.p), 0.1))).rejects.toThrow(/must be synchronous/);
    expect(w.p.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
    await w.doc.applyOp(move(w.path(w.plain), 0.3)); expect(w.plain.position.x).toBe(0.3);
  });
});

describe('R9 a declared type without its participant refuses', () => {
  it('refuses with the declared reason and asks for the feature; nothing applies', async () => {
    const w = world();
    declareTransformCommit('Declared', { loadingReason: 'Tools are loading', feature: 'feat' });
    cleanup.push(() => declareTransformCommit('Declared', null));
    w.plain.userData.realvirtual = { Declared: {} };
    await expect(w.doc.applyOp(move(w.path(w.plain), 0.5))).rejects.toThrow('Tools are loading');
    expect(w.ensure).toHaveBeenCalledWith('feat', 'component:Declared');
    expect(w.plain.position.x).toBe(0); expect(w.doc.ops).toHaveLength(0);
  });
});

describe('9.4 coalescing never folds a step with participant values', () => {
  it('two quick moves stay two history entries', async () => {
    const w = world(); participate();
    await w.doc.applyOp(move(w.path(w.p), 0.1));
    await w.doc.applyOp(move(w.path(w.p), 0.2, 0.1));
    expect(w.doc.ops).toHaveLength(2);
    await w.doc.undo(); expect(w.p.position.x).toBe(0.1); expect(w.value(w.p)).toBe(100);
  });
});

describe('R6 the participant computes from the world matrix the node will have', () => {
  it('equals the applied world matrix for a mirrored node under a rotated, frozen parent', async () => {
    const w = world(); const calls = participate();
    const parent = new Group(); parent.name = 'Frame'; parent.position.set(1, 2, 3); parent.rotation.set(0.3, -0.4, 0.5);
    w.root.add(parent);
    const n = new Object3D(); n.name = 'M'; n.scale.set(-1, 1, 1); n.userData.realvirtual = { TestPoint: { Value: 0 } };
    parent.add(n); w.scene.updateMatrixWorld(true);
    w.registry.registerNode(w.path(parent), parent); w.registry.registerNode(w.path(n), n);
    // Loader freeze: auto-update off, local TRS stale.
    for (const o of [parent, n]) { o.matrixAutoUpdate = false; o.matrixWorldAutoUpdate = false; }
    n.scale.set(1, 1, 1);
    const op: RvTransformNodeOp = { ...h(), kind: 'transformNode', nodePath: w.path(n),
      transform: { position: [0.2, -0.1, 0.4], quaternion: [0, 0.2588190451, 0, 0.9659258263] },
      prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } };
    await w.doc.applyOp(op);
    const predicted: Matrix4 = calls[0].targetWorld;
    const applied = n.matrixWorld.elements;
    predicted.elements.forEach((v, i) => expect(v).toBeCloseTo(applied[i], 9));
    expect(n.scale.x).toBeCloseTo(-1, 9);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2596 phase 1 — atomic FIFO admission of top-level transactions, enqueue-time
 * attribution, notification debt and dispose, on a REAL `RvDocument` (no `whenIdle`
 * before an overlap: the overlaps are what is tested).
 *
 * Contract rules: node-identity 12 (one op log per document, no applied op outside
 * it), commands-mcp 3 (one undoable edit = one history step), documents-projects 6/7
 * (autosave after each committed entry: the notification debt), plugins 4 (dispose
 * releases waiters), signals 8 (beforeRollback once per rolled-back transaction).
 *
 * 9.1 a-j, m of the plan; k (SceneStore) lives in `stale-document-draft.test.ts`,
 * l (planner) in `planner-program-follows-placement.test.ts`. Plus A2 (socket
 * publication bound to its own transaction), A4 (transition vs. tickets), A5 (bind
 * queue holder behind an admitted ticket) and the AssetDocument variants of a, c, g.
 * P1 fix round (Codex review P1): attribution through returned promises and the
 * rename wrapper (2), "no transaction" as an attribution (3), dispose before every
 * transaction body (4). Finding 1 (socket swap) lives in `socket-replace.test.ts`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { RvDocument, RvDocumentDisposedError, RvTransactionOverlapError } from '../src/core/ops/rv-document';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { enqueueDocumentEdit, whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

let seq = 0;
/** A field write `field: prev -> value` (the rig keeps the values). */
function set(field: string, value: number, prev = 0): RvOp {
  seq++;
  return {
    id: `op_adm_${seq}`, ts: 1_000_000 + seq, schemaV: 1, kind: 'setField',
    nodePath: 'Asset/Box', componentType: 'Drive', fieldName: field, value, prev,
  } as RvOp;
}

interface Hold { release: () => void; entered: Promise<void> }

interface Rig {
  doc: RvDocument;
  changed: ReturnType<typeof vi.fn>;
  hook: ReturnType<typeof vi.fn>;
  /** Current field values (forward writes `value`, inverse writes `prev`). */
  values: Map<string, number>;
  /** Forward applies in order (field names). */
  applied: string[];
  /** Throw from the forward apply of this field. */
  failForward: Set<string>;
  holdForward(field: string): Hold;
  holdInverse(field: string): Hold;
}

function rig(name = 'adm'): Rig {
  const values = new Map<string, number>();
  const applied: string[] = [];
  const failForward = new Set<string>();
  const heldF = new Map<string, { wait: Promise<void>; enter: () => void }>();
  const heldI = new Map<string, { wait: Promise<void>; enter: () => void }>();
  const fieldOf = (o: RvOp): string => (o as { fieldName?: string }).fieldName ?? '';
  const forward = async (o: RvOp): Promise<void> => {
    if (o.kind === 'composite') { for (const c of o.ops) await forward(c as RvOp); return; }
    const f = fieldOf(o);
    const h = heldF.get(f);
    if (h) { heldF.delete(f); h.enter(); await h.wait; }
    if (failForward.has(f)) throw new Error(`forward ${f} failed`);
    values.set(f, (o as { value: number }).value);
    applied.push(f);
  };
  const inverse = async (o: RvOp): Promise<void> => {
    if (o.kind === 'composite') { for (const c of [...o.ops].reverse()) await inverse(c as RvOp); return; }
    const f = fieldOf(o);
    const h = heldI.get(f);
    if (h) { heldI.delete(f); h.enter(); await h.wait; }
    values.set(f, (o as { prev: number }).prev);
    const at = applied.lastIndexOf(f);
    if (at >= 0) applied.splice(at, 1);
  };
  const changed = vi.fn();
  const hook = vi.fn();
  const doc = new RvDocument({
    id: name, name, mode: 'scene', onChanged: changed,
    executor: { applyForward: forward, applyInverse: inverse },
  } as ConstructorParameters<typeof RvDocument>[0]);
  doc.attachCommitHook(hook);
  const holder = (map: Map<string, { wait: Promise<void>; enter: () => void }>) => (field: string): Hold => {
    let release!: () => void, enter!: () => void;
    const wait = new Promise<void>((r) => { release = r; });
    const entered = new Promise<void>((r) => { enter = r; });
    map.set(field, { wait, enter });
    return { release: () => release(), entered };
  };
  return { doc, changed, hook, values, applied, failForward, holdForward: holder(heldF), holdInverse: holder(heldI) };
}

const tick = (ms = 10) => new Promise<void>((r) => setTimeout(r, ms));
/** Labels of the history entries (composites by label, primitives by field). */
const labels = (doc: RvDocument): string[] =>
  doc.ops.map((o) => (o.kind === 'composite' ? o.label : `op:${(o as { fieldName?: string }).fieldName}`));
/** A transaction body that records when it started, applies `ops` and awaits them. */
function body(doc: RvDocument, log: string[], label: string, ...ops: RvOp[]) {
  return async () => { log.push(label); for (const o of ops) await doc.applyOp(o); };
}
/** End A without awaiting, with its commit queued behind a held forward op: A SETTLES. */
function settlingA(r: Rig, field = 'A', opts?: Parameters<RvDocument['beginTransaction']>[1]): { hold: Hold; ending: Promise<unknown> } {
  const hold = r.holdForward(field);
  const t = r.doc.beginTransaction('A', opts);
  void r.doc.applyOp(set(field, 1));
  const ending = r.doc.endTransaction(t).catch((e: unknown) => e);
  return { hold, ending };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('plan-2596 9.1 a/b — FIFO admission while a transaction settles', () => {
  it('a: B and C at depth 0 while A settles are queued and admitted in FIFO order after A; history [A, B, C]', async () => {
    const r = rig();
    const log: string[] = [];
    const { hold, ending } = settlingA(r);
    await hold.entered;
    expect(r.doc.inTransaction).toBe(false);
    expect(r.doc.transactionOpen).toBe(true);
    const b = r.doc.withTransaction('B', body(r.doc, log, 'B', set('B', 2)));
    const c = r.doc.withTransaction('C', body(r.doc, log, 'C', set('C', 3)));
    await tick();
    expect(log, 'nobody opens while A settles').toEqual([]);
    hold.release();
    await Promise.all([ending, b, c]);
    expect(log).toEqual(['B', 'C']);
    expect(labels(r.doc)).toEqual(['A', 'B', 'C']);
    expect(r.doc.transactionOpen).toBe(false);
  });

  it('a: A ABORTS with a delayed rollback; its rollback touches neither B nor C', async () => {
    const r = rig();
    const log: string[] = [];
    const t = r.doc.beginTransaction('A');
    await r.doc.applyOp(set('X', 1));
    const held = r.holdInverse('X');
    const aborting = r.doc.abortTransaction(t);
    await held.entered;
    const b = r.doc.withTransaction('B', body(r.doc, log, 'B', set('B', 2)));
    const c = r.doc.withTransaction('C', body(r.doc, log, 'C', set('C', 3)));
    await tick();
    expect(log).toEqual([]);
    held.release();
    await Promise.all([aborting, b, c]);
    expect(log).toEqual(['B', 'C']);
    expect(labels(r.doc)).toEqual(['B', 'C']);
    expect(r.applied).toEqual(['B', 'C']);
    expect(r.values.get('X')).toBe(0);
  });

  it('b: four callers woken by ONE settlement are admitted one by one, each after the previous settled', async () => {
    const r = rig();
    const log: string[] = [];
    const { hold, ending } = settlingA(r);
    await hold.entered;
    const names = ['B', 'C', 'D', 'E'];
    const runs = names.map((n) => r.doc.withTransaction(n, async () => {
      log.push(`start ${n}`);
      // Nobody else is admitted while this one collects.
      expect(log.filter((l) => l.startsWith('start')).length - log.filter((l) => l.startsWith('end')).length).toBe(1);
      await r.doc.applyOp(set(n, 1));
      log.push(`end ${n}`);
    }));
    hold.release();
    await Promise.all([ending, ...runs]);
    expect(log).toEqual(names.flatMap((n) => [`start ${n}`, `end ${n}`]));
    expect(labels(r.doc)).toEqual(['A', ...names]);
  });
});

describe('plan-2596 9.1 c/d — a non-awaited end and the synchronous overlap', () => {
  it('c: end A not awaited + withTransaction B at once: B is admitted after A settled; two entries, undo/redo each', async () => {
    const r = rig();
    const t = r.doc.beginTransaction('A');
    void r.doc.applyOp(set('A', 1));
    const ending = r.doc.endTransaction(t);
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('B', 2)); });
    await Promise.all([ending, b]);
    expect(labels(r.doc)).toEqual(['A', 'B']);
    await r.doc.undo();
    expect(r.applied).toEqual(['A']);
    await r.doc.undo();
    expect(r.applied).toEqual([]);
    await r.doc.redo();
    await r.doc.redo();
    expect(r.applied).toEqual(['A', 'B']);
  });

  it('d: a synchronous beginTransaction at depth 0 while A settles throws RvTransactionOverlapError naming both labels', async () => {
    const r = rig();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    let thrown: unknown = null;
    try { r.doc.beginTransaction('Late'); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(RvTransactionOverlapError);
    expect(String((thrown as Error).message)).toMatch(/"Late"/);
    expect(String((thrown as Error).message)).toMatch(/"A"/);
    hold.release();
    await ending;
    expect(labels(r.doc)).toEqual(['A']);
  });

  it('d: ... and while a ticket is queued (names the settling transaction), a nested begin at depth > 0 still folds in', async () => {
    const r = rig();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    const b = r.doc.withTransaction('B', async () => {
      // Depth 1 inside B: a nested begin folds into B, no error.
      const inner = r.doc.beginTransaction('Inner');
      await r.doc.applyOp(set('Inner', 5));
      await r.doc.endTransaction(inner);
    });
    expect(() => r.doc.beginTransaction('Sync')).toThrow(RvTransactionOverlapError);
    hold.release();
    await Promise.all([ending, b]);
    expect(labels(r.doc)).toEqual(['A', 'B']);
    expect((r.doc.ops[1] as { ops: RvOp[] }).ops).toHaveLength(1);
  });
});

describe('plan-2596 9.1 e/f — enqueue-time attribution of ops and detached failures', () => {
  it('e: ops queued in A land in A; an op queued after A ended is its own entry; B gets only its own op', async () => {
    const r = rig();
    const hold = r.holdForward('a1');
    const t = r.doc.beginTransaction('A');
    void r.doc.applyOp(set('a1', 1));
    void r.doc.applyOp(set('a2', 1));
    const ending = r.doc.endTransaction(t);
    const late = r.doc.applyOp(set('late', 1));
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('b', 1)); });
    hold.release();
    await Promise.all([ending, late, b]);
    expect(labels(r.doc)).toEqual(['A', 'op:late', 'B']);
    expect((r.doc.ops[0] as { ops: RvOp[] }).ops.map((o) => (o as { fieldName: string }).fieldName)).toEqual(['a1', 'a2']);
    expect((r.doc.ops[2] as { ops: RvOp[] }).ops.map((o) => (o as { fieldName: string }).fieldName)).toEqual(['b']);
  });

  it('e: an op queued BEFORE a transaction opened is never folded into it (its own entry, announced after it settled)', async () => {
    const r = rig();
    const hold = r.holdForward('pre');
    const pre = r.doc.applyOp(set('pre', 1));
    const t = r.doc.beginTransaction('T');
    void r.doc.applyOp(set('t', 1));
    hold.release();
    await pre;
    await r.doc.abortTransaction(t);
    expect(labels(r.doc)).toEqual(['op:pre']);
    expect(r.applied).toEqual(['pre']);
    expect(r.hook).toHaveBeenCalledTimes(1);
  });

  it('f: a detached failure in A, A ended at once and B queued: only A fails and rolls back, B commits', async () => {
    const r = rig();
    r.failForward.add('boom');
    const t = r.doc.beginTransaction('A');
    void r.doc.applyOp(set('ok1', 1));
    r.doc.applyOpDetached(set('boom', 1));
    const ending = r.doc.endTransaction(t).then(() => 'committed', (e: unknown) => e);
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('b', 1)); });
    const [aOutcome] = await Promise.all([ending, b]);
    expect(String((aOutcome as Error).message)).toMatch(/boom/);
    expect(labels(r.doc)).toEqual(['B']);
    expect(r.applied).toEqual(['b']);
    expect(r.values.get('ok1')).toBe(0);
  });
});

describe('plan-2596 9.1 g/h — values and notification debt', () => {
  it('g: A sets 0->1 and aborts, B (queued meanwhile) sets 2 reading the value AFTER the rollback; undo B restores 0; redo; save + reload', async () => {
    const r = rig();
    r.values.set('F', 0);
    const t = r.doc.beginTransaction('A');
    await r.doc.applyOp(set('F', 1, r.values.get('F')));
    const held = r.holdInverse('F');
    const aborting = r.doc.abortTransaction(t);
    await held.entered;
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('F', 2, r.values.get('F'))); });
    held.release();
    await Promise.all([aborting, b]);
    expect(r.values.get('F')).toBe(2);
    await r.doc.undo();
    expect(r.values.get('F')).toBe(0);
    await r.doc.redo();
    expect(r.values.get('F')).toBe(2);
    // "save + reload": the saved recipe replayed onto a fresh document gives the same value.
    const saved = r.doc.draftOps;
    r.doc.markSaved();
    const fresh = rig('reloaded');
    fresh.values.set('F', 0);
    await fresh.doc.replayOps(saved);
    expect(fresh.values.get('F')).toBe(2);
    await fresh.doc.undo();
    expect(fresh.values.get('F')).toBe(0);
  });

  it.each([['plain', undefined], ['keyed', { key: 'k' }]] as const)('h: %s commit A, then B ends empty: commit hook and onChanged once for A', async (_n, coalesce) => {
    const r = rig();
    const { hold, ending } = settlingA(r, 'A', coalesce ? { coalesce } : undefined);
    await hold.entered;
    const b = r.doc.withTransaction('B', async () => {});
    hold.release();
    await Promise.all([ending, b]);
    expect(r.hook).toHaveBeenCalledTimes(1);
    expect(r.changed).toHaveBeenCalledTimes(1);
  });

  it('h: keyed commit A, B aborts: hook once; an own entry booked under B is announced once after B settled', async () => {
    const r = rig();
    await r.doc.withTransaction('A', async () => { await r.doc.applyOp(set('A', 1)); }, { coalesce: { key: 'k' } });
    expect(r.hook).toHaveBeenCalledTimes(1);
    const hold = r.holdForward('own');
    const own = r.doc.applyOp(set('own', 1));
    const t = r.doc.beginTransaction('B');
    hold.release();
    await own;
    expect(r.hook).toHaveBeenCalledTimes(1);
    await r.doc.abortTransaction(t);
    expect(r.hook).toHaveBeenCalledTimes(2);
    expect(r.changed).toHaveBeenCalledTimes(2);
    expect(labels(r.doc)).toEqual(['A', 'op:own']);
  });
});

describe('plan-2596 9.1 i/j/m — publications, dispose, re-entry', () => {
  it('i: an afterTransactionCommit callback and a commit hook each start a transaction: all complete, no self-wait (R1)', async () => {
    const r = rig();
    const started: Array<Promise<unknown>> = [];
    let hooked = false;
    r.doc.attachCommitHook(() => {
      if (hooked) return;
      hooked = true;
      started.push(r.doc.withTransaction('S', async () => { await r.doc.applyOp(set('S', 1)); }));
    });
    await r.doc.withTransaction('A', async () => {
      await r.doc.applyOp(set('A', 1));
      r.doc.afterTransactionCommit(() => {
        started.push(r.doc.withTransaction('P', async () => { await r.doc.applyOp(set('P', 1)); }));
      });
    });
    const all = Promise.all(started).then(() => 'done');
    expect(await Promise.race([all, tick(2000).then(() => 'deadlock')])).toBe('done');
    expect(labels(r.doc).sort()).toEqual(['A', 'P', 'S']);
    expect(r.doc.transactionOpen).toBe(false);
  });

  it('i: with tickets waiting, a publication of A is queued behind them (FIFO), never folded into the next one', async () => {
    const r = rig();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    let published: Promise<unknown> | null = null;
    // Registered while A still collects would be the normal way; here A has ended, so a
    // registration must not attach to anything foreign: it publishes at once.
    const b = r.doc.withTransaction('B', async () => {
      await r.doc.applyOp(set('B', 1));
      r.doc.afterTransactionCommit(() => {
        published = r.doc.withTransaction('P', async () => { await r.doc.applyOp(set('P', 1)); });
      });
    });
    const c = r.doc.withTransaction('C', async () => { await r.doc.applyOp(set('C', 1)); });
    hold.release();
    await Promise.all([ending, b, c]);
    await published;
    expect(labels(r.doc)).toEqual(['A', 'B', 'C', 'P']);
  });

  it('j: dispose with queued tickets and a delayed rollback: tickets and waiters rejected by name, nothing opens afterwards', async () => {
    const r = rig();
    const log: string[] = [];
    const t = r.doc.beginTransaction('A');
    await r.doc.applyOp(set('X', 1));
    const held = r.holdInverse('X');
    const aborting = r.doc.abortTransaction(t);
    await held.entered;
    const b = r.doc.withTransaction('B', body(r.doc, log, 'B', set('B', 1))).then(() => 'ran', (e: unknown) => e);
    const c = r.doc.withTransaction('C', body(r.doc, log, 'C', set('C', 1))).then(() => 'ran', (e: unknown) => e);
    const waiter = r.doc.whenNoTransaction().then(() => 'woke', (e: unknown) => e);
    r.doc.dispose();
    expect(await b).toBeInstanceOf(RvDocumentDisposedError);
    expect(await c).toBeInstanceOf(RvDocumentDisposedError);
    expect(await waiter).toBeInstanceOf(RvDocumentDisposedError);
    held.release();
    await aborting;
    await tick();
    expect(log).toEqual([]);
    expect(r.doc.inTransaction).toBe(false);
    expect(r.doc.transactionOpen).toBe(false);
    await expect(r.doc.withTransaction('Late', async () => { log.push('Late'); })).rejects.toBeInstanceOf(RvDocumentDisposedError);
    expect(log).toEqual([]);
  });

  it('m: a subscriber re-entering synchronously during the busy notification sees ONE fully open transaction and folds in', async () => {
    const r = rig();
    const seen: Array<{ inTransaction: boolean; transactionOpen: boolean }> = [];
    let reentered = false;
    const off = r.doc.subscribe(() => {
      if (reentered || !r.doc.busy) return;
      reentered = true;
      seen.push({ inTransaction: r.doc.inTransaction, transactionOpen: r.doc.transactionOpen });
      void r.doc.withTransaction('Reentrant', async () => { await r.doc.applyOp(set('R', 1)); });
    });
    await r.doc.withTransaction('Outer', async () => { await r.doc.applyOp(set('O', 1)); });
    off();
    await tick();
    expect(seen).toEqual([{ inTransaction: true, transactionOpen: true }]);
    // No second transaction: the re-entrant body folded into Outer — ONE entry.
    expect(labels(r.doc)).toEqual(['Outer']);
    expect((r.doc.ops[0] as { ops: RvOp[] }).ops).toHaveLength(2);
  });
});

describe('plan-2596 A2/A4/A5 — publication ownership, transitions, bind queue', () => {
  it('A2: a publication registered inside its transaction runs once after ITS commit, also when the next admitted transaction aborts', async () => {
    const r = rig();
    const publish = vi.fn();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    const swap = r.doc.withTransaction('Swap', async () => {
      await r.doc.applyOp(set('swap', 1));
      r.doc.afterTransactionCommit(publish);
    });
    const foreign = r.doc.withTransaction('Foreign', async () => {
      await r.doc.applyOp(set('f', 1));
      throw new Error('foreign aborts');
    }).catch(() => undefined);
    hold.release();
    await Promise.all([ending, swap, foreign]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(labels(r.doc)).toEqual(['A', 'Swap']);
  });

  it('A4: beginTransition is refused while a ticket waits; a ticket is never opened during a transition', async () => {
    const r = rig();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('B', 1)); });
    expect(() => r.doc.beginTransition('descend')).toThrow(RvTransactionOverlapError);
    hold.release();
    await Promise.all([ending, b]);
    expect(labels(r.doc)).toEqual(['A', 'B']);
    const release = r.doc.beginTransition('descend');
    await expect(r.doc.withTransaction('During', async () => {})).rejects.toThrow(/was refused/);
    release();
  });

  it('A5: a writer holding the bind queue, queued behind an admitted ticket, completes; the document settles', async () => {
    const r = rig();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('B', 1)); });
    const bound = enqueueDocumentEdit(r.doc, async () => r.doc.withTransaction('Bind', async () => {
      await r.doc.applyOp(set('bind', 1));
    }));
    hold.release();
    const outcome = await Promise.race([Promise.all([ending, b, bound]).then(() => 'done'), tick(2000).then(() => 'deadlock')]);
    expect(outcome).toBe('done');
    await whenDocumentSettled(r.doc);
    expect(labels(r.doc)).toEqual(['A', 'B', 'Bind']);
  });
});

// ─── 9.1 k — AssetDocument variants of a, c, g (SceneStore: stale-document-draft) ───

function assetRig() {
  const scene = new Scene();
  const root = new Group();
  root.name = 'Asset';
  scene.add(root);
  const node = new Object3D();
  node.name = 'Box';
  node.userData.realvirtual = { Drive: { TargetSpeed: 0 } };
  root.add(node);
  const registry = new NodeRegistry();
  root.traverse((n) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const viewer = {
    holdRendering: () => () => {},
    scene, currentModelRoot: root, registry, signalStore: null, transportManager: null,
    emit() {}, on: () => () => {}, getPlugin: () => undefined,
    markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer, 'Admission');
  const speed = (): unknown => (node.userData.realvirtual as { Drive: { TargetSpeed: unknown } }).Drive.TargetSpeed;
  const write = (value: number) => doc.setFieldAwaited('Asset/Box', 'Drive', 'TargetSpeed', value, speed());
  return { doc, speed, write };
}

describe('plan-2596 9.1 k — AssetDocument (a, c, g)', () => {
  it('a/c: a transaction ended without await + two queued ones: FIFO, three entries, undo/redo each', async () => {
    const a = assetRig();
    try {
      const rv = a.doc.document;
      const t = rv.beginTransaction('A');
      void a.write(1);
      const ending = rv.endTransaction(t);
      const log: string[] = [];
      const b = a.doc.withTransaction('B', async () => { log.push('B'); await a.write(2); });
      const c = a.doc.withTransaction('C', async () => { log.push('C'); await a.write(3); });
      await Promise.all([ending, b, c]);
      expect(log).toEqual(['B', 'C']);
      expect(labels(rv)).toEqual(['A', 'B', 'C']);
      expect(a.speed()).toBe(3);
      await a.doc.undo(); expect(a.speed()).toBe(2);
      await a.doc.undo(); expect(a.speed()).toBe(1);
      await a.doc.redo(); expect(a.speed()).toBe(2);
    } finally { a.doc.dispose(); }
  });

  it('g: A writes 1 and aborts, B queued meanwhile writes 2 from the rolled-back value; undo B restores 0', async () => {
    const a = assetRig();
    try {
      const rv = a.doc.document;
      const t = rv.beginTransaction('A');
      await a.write(1);
      const aborting = rv.abortTransaction(t);
      const b = a.doc.withTransaction('B', async () => { await a.write(2); });
      await Promise.all([aborting, b]);
      expect(a.speed()).toBe(2);
      expect(labels(rv)).toEqual(['B']);
      await a.doc.undo();
      expect(a.speed()).toBe(0);
      await a.doc.redo();
      expect(a.speed()).toBe(2);
    } finally { a.doc.dispose(); }
  });
});

// ─── P1 fix round (Codex review P1, findings 2-4) ───────────────────────

describe('plan-2596 P1 fix 2 — a detached failure keeps its attribution through returned promises and wrappers', () => {
  it('applyPlanned (its returned promise is tracked): A fails and rolls back, B queued meanwhile commits', async () => {
    const r = rig();
    r.failForward.add('boom');
    const t = r.doc.beginTransaction('A');
    void r.doc.applyOp(set('ok1', 1));
    r.doc.trackDetached(r.doc.applyPlanned(() => ({ op: set('boom', 1), result: 'planned' })));
    const ending = r.doc.endTransaction(t).then(() => 'committed', (e: unknown) => e);
    const b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('b', 1)); });
    const [aOutcome] = await Promise.all([ending, b]);
    expect(aOutcome).toBeInstanceOf(Error);
    expect(String((aOutcome as Error).message)).toMatch(/boom/);
    expect(labels(r.doc)).toEqual(['B']);
    expect(r.values.get('ok1')).toBe(0);
  });

  it('AssetDocument.renameNode (the async rename wrapper): an executor failure fails A, B queued meanwhile commits', async () => {
    const a = assetRig();
    try {
      const rv = a.doc.document;
      const forward = rv.executor.applyForward.bind(rv.executor);
      vi.spyOn(rv.executor, 'applyForward').mockImplementation(async (op: RvOp, ...rest: unknown[]) => {
        if (JSON.stringify(op).includes('Box2')) throw new Error('rename executor failed');
        return (forward as (o: RvOp, ...r: unknown[]) => Promise<void>)(op, ...rest);
      });
      const t = rv.beginTransaction('A');
      await a.write(1);
      a.doc.renameNode('Asset/Box', 'Box2', 'Box');
      const ending = rv.endTransaction(t).then(() => 'committed', (e: unknown) => e);
      const b = a.doc.withTransaction('B', async () => { await a.write(2); });
      const [aOutcome] = await Promise.all([ending, b]);
      expect(String((aOutcome as Error)?.message)).toMatch(/rename executor failed/);
      expect(labels(rv)).toEqual(['B']);
      await a.doc.undo();
      expect(a.speed()).toBe(0);
    } finally { a.doc.dispose(); }
  });
});

describe('plan-2596 P1 fix 3 — an op queued outside any transaction belongs to none', () => {
  it('a busy subscriber opening B synchronously while a failing op is queued: B is not poisoned, it commits', async () => {
    const r = rig();
    r.failForward.add('boom');
    let b: Promise<unknown> | null = null;
    const off = r.doc.subscribe(() => {
      if (b || !r.doc.busy || r.doc.inTransaction) return;
      // B still collects when the queued op fails (its body keeps going a moment longer).
      b = r.doc.withTransaction('B', async () => { await r.doc.applyOp(set('b', 1)); await tick(5); })
        .then(() => 'committed', (e: unknown) => e);
    });
    r.doc.applyOpDetached(set('boom', 1));
    off();
    expect(b).not.toBeNull();
    expect(await b).toBe('committed');
    expect(labels(r.doc)).toEqual(['B']);
    expect(r.values.get('b')).toBe(1);
  });
});

describe('plan-2596 P1 fix 4 — dispose stops every further transaction body', () => {
  it('beginTransaction -> dispose -> withTransaction: refused by name, the body never runs; a nested begin is refused too', async () => {
    const r = rig();
    const t = r.doc.beginTransaction('A');
    r.doc.dispose();
    const ran = vi.fn();
    await expect(r.doc.withTransaction('Nested', async () => { ran(); })).rejects.toBeInstanceOf(RvDocumentDisposedError);
    expect(ran).not.toHaveBeenCalled();
    expect(() => r.doc.beginTransaction('Nested begin')).toThrow(RvDocumentDisposedError);
    await r.doc.abortTransaction(t);
  });

  it('dispose from the busy subscriber of a ticket admission: the admitted body never runs, the ticket rejects by name', async () => {
    const r = rig();
    const { hold, ending } = settlingA(r);
    await hold.entered;
    const ran = vi.fn();
    const b = r.doc.withTransaction('B', async () => { ran(); }).then(() => 'ran', (e: unknown) => e);
    let disposed = false;
    r.doc.subscribe(() => {
      if (disposed || !r.doc.inTransaction) return;
      disposed = true;
      r.doc.dispose();
    });
    hold.release();
    await ending;
    expect(await b).toBeInstanceOf(RvDocumentDisposedError);
    expect(disposed).toBe(true);
    expect(ran).not.toHaveBeenCalled();
  });
});

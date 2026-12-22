// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 1b fix round (Codex review p1b2, findings 1 and 4) at the document level.
 *
 * 1. An `applyPlanned(…, { ownEntry: true })` record that lands while a FOREIGN
 *    transaction is open is its own history entry, but its commit notification
 *    (`onChanged`, commit hooks) is suppressed by that transaction. It must be
 *    delivered when the transaction closes, also when it ends empty or aborts.
 * 4. `transactionOpen` stays true until a rollback AND its cleanup finished. Since
 *    plan-2596 no transaction begins meanwhile: a synchronous begin is refused
 *    (`RvTransactionOverlapError`), a `withTransaction` is admitted after it.
 */

import { describe, expect, it, vi } from 'vitest';
import { RvDocument, RvTransactionOverlapError } from '../src/core/ops/rv-document';
import type { RvOp } from '../src/core/ops/rv-unified-ops';

let seq = 0;
function op(field: string): RvOp {
  seq++;
  return {
    id: `op_settle_${seq}`, ts: 1_000_000 + seq, schemaV: 1, kind: 'setField',
    nodePath: 'Asset/Box', componentType: 'Drive', fieldName: field, value: seq, prev: 0,
  } as RvOp;
}

interface Rig {
  doc: RvDocument;
  changed: ReturnType<typeof vi.fn>;
  hook: ReturnType<typeof vi.fn>;
  applied: string[];
  /** Called inside the forward apply of the op with this field (before it applies). */
  onForward: Map<string, () => void>;
  /** Hold the inverse apply of the op with this field until released. */
  holdInverse(field: string): { release: () => void; entered: Promise<void> };
}

function rig(): Rig {
  const applied: string[] = [];
  const onForward = new Map<string, () => void>();
  const heldInverse = new Map<string, { wait: Promise<void>; enter: () => void }>();
  const changed = vi.fn();
  const hook = vi.fn();
  const fieldOf = (o: RvOp): string => (o as { fieldName?: string }).fieldName ?? '';
  // A committed transaction is ONE composite entry: undo/redo hand it over whole.
  const forward = async (o: RvOp): Promise<void> => {
    if (o.kind === 'composite') { for (const c of o.ops) await forward(c as RvOp); return; }
    onForward.get(fieldOf(o))?.();
    applied.push(fieldOf(o));
  };
  const inverse = async (o: RvOp): Promise<void> => {
    if (o.kind === 'composite') { for (const c of [...o.ops].reverse()) await inverse(c as RvOp); return; }
    const h = heldInverse.get(fieldOf(o));
    if (h) { heldInverse.delete(fieldOf(o)); h.enter(); await h.wait; }
    const at = applied.lastIndexOf(fieldOf(o));
    if (at >= 0) applied.splice(at, 1);
  };
  const doc = new RvDocument({
    id: 'settle', name: 'settle', mode: 'scene',
    onChanged: changed,
    executor: { applyForward: forward, applyInverse: inverse },
  } as ConstructorParameters<typeof RvDocument>[0]);
  doc.attachCommitHook(hook);
  return {
    doc, changed, hook, applied, onForward,
    holdInverse(field: string) {
      let release!: () => void, enter!: () => void;
      const wait = new Promise<void>((r) => { release = r; });
      const entered = new Promise<void>((r) => { enter = r; });
      heldInverse.set(field, { wait, enter });
      return { release: () => release(), entered };
    },
  };
}

const tick = (ms = 10) => new Promise<void>((r) => setTimeout(r, ms));

describe('plan-2592 1b fix 1 — an own entry booked under a foreign transaction is still announced', () => {
  it.each(['empty', 'abort', 'commit'] as const)('foreign transaction begins during the apply and ends %s: onChanged + commit hook fire exactly once', async (end) => {
    const r = rig();
    let token: ReturnType<RvDocument['beginTransaction']> | null = null;
    r.onForward.set('Own', () => { token = r.doc.beginTransaction('Foreign'); });
    await r.doc.applyPlanned(() => ({ op: op('Own'), result: 1 }), { ownEntry: true });
    expect(r.doc.opCount).toBe(1);
    expect(r.doc.transactionOpen).toBe(true);
    expect(r.changed).not.toHaveBeenCalled();
    expect(r.hook).not.toHaveBeenCalled();
    if (end === 'commit') await r.doc.applyOp(op('Foreign'));
    if (end === 'abort') await r.doc.abortTransaction(token!);
    else await r.doc.endTransaction(token!);
    expect(r.doc.transactionOpen).toBe(false);
    expect(r.changed).toHaveBeenCalledTimes(1);
    expect(r.hook).toHaveBeenCalledTimes(1);
    expect(r.doc.opCount).toBe(end === 'commit' ? 2 : 1);
    expect(r.applied).toContain('Own');
  });

  it('a nested foreign transaction closes only at its outermost end; the announcement waits for that', async () => {
    const r = rig();
    let outer: ReturnType<RvDocument['beginTransaction']> | null = null;
    r.onForward.set('Own', () => { outer = r.doc.beginTransaction('Foreign'); });
    await r.doc.applyPlanned(() => ({ op: op('Own'), result: 1 }), { ownEntry: true });
    const inner = r.doc.beginTransaction('Inner');
    await r.doc.endTransaction(inner);
    expect(r.changed).not.toHaveBeenCalled();
    await r.doc.endTransaction(outer!);
    expect(r.changed).toHaveBeenCalledTimes(1);
  });
});

describe('plan-2592 1b fix 4 — a transaction is busy until its rollback and cleanup finished', () => {
  // plan-2596 (R3-b): a transaction can no longer BEGIN during the rollback. A synchronous
  // begin there is refused loudly; withTransaction takes a ticket and is opened by the
  // document after the rollback and its cleanup finished.
  it('abort with a delayed inverse: transactionOpen stays true, waiters wait; a sync begin meanwhile is refused, a queued one is admitted after it', async () => {
    const r = rig();
    const t1 = r.doc.beginTransaction('Old');
    await r.doc.applyOp(op('Slow'));
    const held = r.holdInverse('Slow');
    const aborting = r.doc.abortTransaction(t1);
    await held.entered;
    expect(r.doc.inTransaction).toBe(false);
    expect(r.doc.transactionOpen).toBe(true);
    let woke = false;
    void r.doc.whenNoTransaction().then(() => { woke = true; });
    await tick();
    expect(woke).toBe(false);
    // A caller that does not wait: refused, naming both transactions.
    expect(() => r.doc.beginTransaction('New')).toThrow(RvTransactionOverlapError);
    expect(() => r.doc.beginTransaction('New')).toThrow(/"New".*"Old"/);
    // A caller that waits: admitted after the rollback, its buffer is its own.
    let opened = false;
    const queued = r.doc.withTransaction('New', async () => {
      opened = true;
      await r.doc.applyOp(op('NewA'));
      await r.doc.applyOp(op('NewB'));
    });
    await tick();
    expect(opened, 'not opened during the rollback').toBe(false);
    held.release();
    await aborting;
    await queued;
    expect(r.doc.transactionOpen).toBe(false);
    expect(r.doc.opCount).toBe(1);
    expect(r.doc.describeUndo()).toContain('New');
    expect(r.applied).toEqual(['NewA', 'NewB']);
    await tick();
    expect(woke).toBe(true);
    // One undo takes the whole new transaction back.
    await r.doc.undo();
    expect(r.applied).toEqual([]);
    expect(r.doc.opCount).toBe(0);
  });

  it('a failed commit (rolled back) is busy until its rollback finished', async () => {
    const r = rig();
    const t1 = r.doc.beginTransaction('Failing');
    await r.doc.applyOp(op('Slow'));
    r.onForward.set('Boom', () => { throw new Error('boom'); });
    // A detached failure poisons the transaction: its end rolls back.
    r.doc.applyOpDetached(op('Boom'));
    await r.doc.whenIdle?.();
    await tick();
    const held = r.holdInverse('Slow');
    const ending = r.doc.endTransaction(t1).catch((e: unknown) => e);
    await held.entered;
    expect(r.doc.transactionOpen).toBe(true);
    held.release();
    await ending;
    expect(r.doc.transactionOpen).toBe(false);
    expect(r.doc.opCount).toBe(0);
    expect(r.applied).toEqual([]);
  });

  it('a plain commit still wakes waiters and leaves nothing open (unchanged behaviour)', async () => {
    const r = rig();
    const t = r.doc.beginTransaction('Plain');
    await r.doc.applyOp(op('A'));
    let woke = false;
    void r.doc.whenNoTransaction().then(() => { woke = true; });
    await r.doc.endTransaction(t);
    await tick();
    expect(woke).toBe(true);
    expect(r.doc.transactionOpen).toBe(false);
    expect(r.doc.opCount).toBe(1);
    expect(r.changed).toHaveBeenCalledTimes(1);
  });
});

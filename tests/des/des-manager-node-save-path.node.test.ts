// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2438 Phase 1 (LOP #345) — after des.setEnd / des.seed.set the document must stay saveable.
 *
 * The scene fold (`materialise`) is what the bake consumes: a field overlay that is NOT folded into
 * the spec of the node an `addNode` op created stays in `overlay.nodes`, addresses a node the GLB does
 * not hold and makes the save throw `NodeNotFoundError`. So "overlay empty, one added node carrying the
 * value, setField path == addNode path" is the exact precondition of a saveable document.
 *
 * Atomicity: the creation of the `Simulation` node and its field writes are ONE transaction — a write
 * that fails leaves no node, no op, no dirty state and no live change behind (commands-mcp 2 / 3).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';

const holder = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => holder.store }));

import { RvDocument } from '../../src/core/ops/rv-document';
import type { RvOp } from '../../src/core/ops/rv-unified-ops';
import { materialise } from '../../src/core/hmi/scene/rv-scene-edits';
import { setActiveEditTarget } from '../../src/core/hmi/rv-edit-target';
import {
  applyDesClockSettings, applyDesMasterSeed, findDesManager,
  DES_END_TIME_FIELD, DES_MANAGER_COMPONENT, DES_MANAGER_NODE, DES_MASTER_SEED_FIELD, DES_STAT_RESET_FIELD,
} from '../../src/core/material-flow/des-manager-node';

type Anyop = { kind: string; nodePath?: string; spec?: { name: string; components: Record<string, Record<string, unknown>> };
  componentType?: string; fieldName?: string; value?: unknown; prev?: unknown; ops?: Anyop[] };

/** A scene with one top-level child whose registry path is `parent` ('' = the document root). */
function fixture(parent: string, opts: { dropField?: string; throwField?: string; placed?: boolean; existing?: boolean } = {}) {
  const root = new Object3D(); root.name = 'Scene';
  const child = new Object3D(); child.name = 'Cell'; root.add(child);
  if (opts.existing) {
    const n = new Object3D(); n.name = DES_MANAGER_NODE;
    n.userData.realvirtual = { [DES_MANAGER_COMPONENT]: { [DES_END_TIME_FIELD]: 86400, [DES_STAT_RESET_FIELD]: 0, [DES_MASTER_SEED_FIELD]: 0 } };
    child.add(n);
  }
  const nodeOf = () => root.getObjectByName(DES_MANAGER_NODE) ?? null;
  const executor = {
    async applyForward(op: RvOp) {
      const o = op as unknown as Anyop;
      if (o.kind === 'composite') { for (const item of o.ops!) await executor.applyForward(item as unknown as RvOp); return; }
      if (o.kind === 'addNode') {
        const n = new Object3D(); n.name = o.spec!.name;
        n.userData.realvirtual = JSON.parse(JSON.stringify(o.spec!.components));
        child.add(n);
      } else if (o.kind === 'setField') {
        const n = nodeOf();
        if (!n) throw new Error(`setField on a missing node: ${o.nodePath}`);
        if (o.fieldName === opts.throwField) throw new Error('executor refused the write');
        if (o.fieldName === opts.dropField) return;
        (n.userData.realvirtual[o.componentType!] ??= {})[o.fieldName!] = o.value;
      }
    },
    async applyInverse(op: RvOp) {
      const o = op as unknown as Anyop;
      for (const item of [...(o.kind === 'composite' ? o.ops! : [o])].reverse()) {
        if (item.kind === 'addNode') nodeOf()?.removeFromParent();
        else if (item.kind === 'setField') { const n = nodeOf(); if (n) n.userData.realvirtual[item.componentType!][item.fieldName!] = item.prev; }
      }
    },
  };
  const doc = new RvDocument({ id: 'planner', name: '', mode: 'scene', executor });
  holder.store = {
    applyOp: (op: RvOp) => doc.applyOp(op),
    withTransaction: (label: string, fn: () => Promise<void>) => doc.withTransaction(label, fn),
    isTransient: () => false,
  };
  const viewer = {
    scene: root,
    registry: {
      getPathForNode: (n: Object3D) => (n === child ? parent : null),
      // placed content: the parent is a reference node, makeAddNodeOp refuses to add below it
      ...(opts.placed ? { getNode: (path: string) => (path === parent ? child : null), isReferenceNode: (n: Object3D) => n === child } : {}),
    },
    simulationKernel: null,
  };
  const ctl = {
    endTime: 86400, statResetTime: 0, masterSeed: 42,
    setEndTime: vi.fn(function (this: { endTime: number }, s: number) { this.endTime = s; }),
    setStatResetTime: vi.fn(), setMasterSeed: vi.fn(),
  };
  return { root, doc, viewer, ctl, nodeOf };
}

afterEach(() => { setActiveEditTarget(null); holder.store = null; });

describe.each([['Cell'], ['']])('Simulation node under a registered top-level parent %j', (parent) => {
  const runs = [
    ['des.setEnd', DES_END_TIME_FIELD, 7200, (f: ReturnType<typeof fixture>) => applyDesClockSettings(f.viewer as never, f.ctl, { end: 7200 })],
    ['des.seed.set', DES_MASTER_SEED_FIELD, 43, (f: ReturnType<typeof fixture>) => applyDesMasterSeed(f.viewer as never, f.ctl, 43)],
  ] as const;

  it.each(runs)('%s: the document folds saveable — no unresolved overlay, one node carrying the value', async (_name, field, value, run) => {
    const f = fixture(parent);
    expect(await run(f)).toEqual({ ok: true });
    const ops = f.doc.ops as unknown as Anyop[];
    const flat = ops.flatMap(o => (o.kind === 'composite' ? o.ops! : [o]));
    const add = flat.find(o => o.kind === 'addNode')!;
    const sets = flat.filter(o => o.kind === 'setField');
    expect(add.nodePath).toBeTruthy();
    expect(sets.length).toBeGreaterThan(0);
    for (const s of sets) expect(s.nodePath, 'field path = add path').toBe(add.nodePath);
    const m = materialise(f.doc.ops);
    expect(Object.keys(m.overlay.nodes), 'an overlay left over throws NodeNotFoundError at save').toEqual([]);
    expect(m.addedNodes).toHaveLength(1);
    expect(m.addedNodes[0].spec.components[DES_MANAGER_COMPONENT][field]).toBe(value);
  });

  it('round trip: the value is there after the fold is loaded again; one undo step per command, undo and redo restore it', async () => {
    const f = fixture(parent);
    expect(await applyDesClockSettings(f.viewer as never, f.ctl, { end: 7200 })).toEqual({ ok: true });
    // "reload": a fresh scene built from the folded spec holds the value
    const spec = materialise(f.doc.ops).addedNodes[0].spec;
    const reloaded = new Object3D(); const n = new Object3D(); n.name = spec.name;
    n.userData.realvirtual = JSON.parse(JSON.stringify(spec.components)); reloaded.add(n);
    expect(findDesManager(reloaded)?.endTime).toBe(7200);
    // exactly one history step
    expect(f.doc.historyHead().undoLen).toBe(1);
    await f.doc.undo();
    expect(f.nodeOf()).toBeNull();
    expect(f.doc.opCount).toBe(0);
    await f.doc.redo();
    expect(findDesManager(f.root)?.endTime).toBe(7200);
  });

  it('atomic: a field write the document drops leaves no node, no op, no dirty state and no live change', async () => {
    const f = fixture(parent, { dropField: DES_END_TIME_FIELD });
    const result = await applyDesClockSettings(f.viewer as never, f.ctl, { end: 7200 });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('did not accept') });
    expect(f.nodeOf(), 'no Simulation node left behind').toBeNull();
    expect(f.doc.opCount).toBe(0);
    expect(f.doc.dirty).toBe(false);
    expect(f.doc.historyHead().undoLen).toBe(0);
    expect(f.ctl.setEndTime).not.toHaveBeenCalled();
    expect(f.ctl.endTime).toBe(86400);
  });

  const untouched = (f: ReturnType<typeof fixture>) => {
    expect(f.nodeOf(), 'no Simulation node left behind').toBeNull();
    expect(f.doc.opCount).toBe(0);
    expect(f.doc.dirty).toBe(false);
    expect(f.doc.historyHead().undoLen).toBe(0);
    expect(f.ctl.setEndTime).not.toHaveBeenCalled();
    expect(f.ctl.endTime).toBe(86400);
  };

  it('atomic: the executor throws on the field write while the manager node does not exist yet — no node remains', async () => {
    const f = fixture(parent, { throwField: DES_END_TIME_FIELD });
    expect(await applyDesClockSettings(f.viewer as never, f.ctl, { end: 7200 })).toMatchObject({ ok: false, code: 'failed' });
    untouched(f);
  });

  it('atomic: planning the creation throws (parent in placed content) — refused, nothing changed', async () => {
    const f = fixture(parent, { placed: true });
    expect(await applyDesClockSettings(f.viewer as never, f.ctl, { end: 7200 })).toMatchObject({ ok: false, code: 'refused', reason: expect.stringContaining('placed content') });
    expect(await applyDesMasterSeed(f.viewer as never, f.ctl, 43)).toMatchObject({ ok: false, code: 'refused', reason: expect.stringContaining('placed content') });
    untouched(f);
    expect(f.ctl.setMasterSeed).not.toHaveBeenCalled();
  });
});

describe.each([['des.setEnd', DES_END_TIME_FIELD, 86400, 7200, (f: ReturnType<typeof fixture>) => applyDesClockSettings(f.viewer as never, f.ctl, { end: 7200 })],
  ['des.seed.set', DES_MASTER_SEED_FIELD, 0, 43, (f: ReturnType<typeof fixture>) => applyDesMasterSeed(f.viewer as never, f.ctl, 43)]] as const)(
  '%s: one history step, undo and redo', (_name, field, before, after, run) => {
  it.each([['first creation of the manager node', false], ['existing manager node', true]] as const)('%s', async (_label, existing) => {
    const f = fixture('Cell', { existing });
    const value = () => (f.nodeOf()?.userData.realvirtual[DES_MANAGER_COMPONENT] as Record<string, unknown> | undefined)?.[field];
    expect(await run(f)).toEqual({ ok: true });
    expect(f.doc.historyHead().undoLen, 'exactly one history step').toBe(1);
    expect(value()).toBe(after);
    await f.doc.undo();
    expect(f.doc.historyHead().undoLen).toBe(0);
    if (existing) expect(value()).toBe(before); else expect(f.nodeOf()).toBeNull();
    await f.doc.redo();
    expect(f.doc.historyHead().undoLen).toBe(1);
    expect(value()).toBe(after);
  });
});

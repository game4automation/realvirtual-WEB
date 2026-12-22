// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2599 — the owner tag of an edit inside a placement (design 3, K1-K6).
 *
 * Every op the scene document records is stamped with the id of the planner
 * placement that owns its target (`placementId`), captured ONCE by `RvDocument`
 * after the expansion and before the op executes (K5), and never resolved again
 * (K6). `materialise` skips the ops of a placement whose last add/remove is a
 * remove, BEFORE the path fold (K3).
 *
 * The documents here are real `RvDocument`s with the production resolver
 * (`resolvePlacementOwner`) as their stamping hook, over a small three.js tree
 * and a double executor that adds/removes placement roots like the planner does.
 * The real SceneStore + planner + bake run in `placement-remove-save-roundtrip.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { materialise, placementOwnerOf, resolvePlacementOwner } from '../src/core/hmi/scene/rv-scene-edits';
import { RvDocument } from '../src/core/ops/rv-document';
import { makeSceneComposite, type RvOp, type RvPrimitiveOp, type RvScenePrimitiveOp } from '../src/core/ops/rv-unified-ops';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';

// ─── A tiny planner world ───────────────────────────────────────────────

let seq = 0;
/** Ops far apart in time: nothing coalesces unless a test says so. */
function hdr(ts?: number) { seq++; return { id: `op_2599_${seq}`, ts: ts ?? 1_000_000 + seq * 10_000, schemaV: 1 as const }; }
const T0: [number, number, number] = [0, 0, 0];
const S1: [number, number, number] = [1, 1, 1];
function record(id: string, label: string): PlacedComponent {
  return { id, catalogId: 'cat:wall', glbUrl: 'blob:wall', label, position: T0, rotation: T0, scale: S1 };
}

function makeWorld() {
  const scene = new Scene();
  const layout = new Group(); layout.name = 'Layout'; scene.add(layout);
  const paths = new Map<string, Object3D>();
  const pathOf = (n: Object3D): string => {
    const names: string[] = [];
    for (let c: Object3D | null = n; c && c !== scene; c = c.parent) names.unshift(c.name);
    return names.join('/');
  };
  const reindex = (): void => { paths.clear(); layout.traverse((n) => { paths.set(pathOf(n), n); }); };
  const registry = { getNode: (p: string) => paths.get(p) ?? null, getNodeExact: (p: string) => paths.get(p) ?? null } as unknown as NodeRegistry;
  const roots = new Map<string, Object3D>();
  /** What the planner builds for a placement: a record root and its content. */
  const build = (p: PlacedComponent): Object3D => {
    const root = new Group(); root.name = p.label; root.userData._layoutId = p.id;
    const family = new Group(); family.name = 'Family'; root.add(family);
    const part = new Group(); part.name = 'Part'; family.add(part);
    return root;
  };
  const add = (p: PlacedComponent): void => { const root = roots.get(p.id) ?? build(p); roots.set(p.id, root); layout.add(root); reindex(); };
  const remove = (id: string): void => { roots.get(id)?.removeFromParent(); reindex(); };
  /** Announces each primitive right before it runs, as the production executors do (K5). */
  const forward = (op: RvOp, inverse: boolean, before?: (op: RvPrimitiveOp) => void): void => {
    for (const child of op.kind === 'composite' ? (inverse ? [...op.ops].reverse() : op.ops) : [op]) {
      before?.(child as RvPrimitiveOp);
      if (child.kind === 'addPlacement') {
        if (inverse) remove(child.placement.id); else add(child.placement);
      } else if (child.kind === 'removePlacement') {
        if (inverse) add(child.placement); else remove(child.placementId);
      }
    }
  };
  const owner = vi.fn((op: RvPrimitiveOp) => resolvePlacementOwner(op, registry));
  const doc = new RvDocument({
    id: 'scene', name: 'Layout', mode: 'scene', placementOwnerOf: owner,
    executor: { applyForward: async (op, before) => forward(op, false, before), applyInverse: async (op) => forward(op, true) },
  });
  const rename = (id: string, name: string): void => { roots.get(id)!.name = name; reindex(); };
  reindex();
  return { scene, layout, registry, doc, owner, roots, reindex, rename, pathOf };
}
type World = ReturnType<typeof makeWorld>;

const place = (w: World, id: string, label: string) => w.doc.applyOp({ ...hdr(), kind: 'addPlacement', placement: record(id, label) });
const unplace = (w: World, id: string, label: string, nodePath?: string) =>
  w.doc.applyOp({ ...hdr(), kind: 'removePlacement', placementId: id, placement: record(id, label), ...(nodePath ? { nodePath } : {}) });
const setF = (nodePath: string, fieldName: string, value: unknown, ts?: number): RvScenePrimitiveOp =>
  ({ ...hdr(ts), kind: 'setField', nodePath, componentType: 'ParametricComponent', fieldName, value, prev: undefined });
const ownersOf = (op: RvOp): Array<string | undefined> => (op.kind === 'composite' ? op.ops : [op]).map(placementOwnerOf);

// ─── The stamp, per op kind ─────────────────────────────────────────────

describe('plan-2599 the owner stamp is captured per op kind at the record point', () => {
  const P = 'Layout/W/Family/Part';
  const F = 'Layout/W/Family';
  const spec = (parentPath: string) => ({ parentPath, name: 'N', position: T0, quaternion: [0, 0, 0, 1] as [number, number, number, number], scale: S1, components: {} });
  const kinds: Array<[string, Record<string, unknown>]> = [
    ['setField', { nodePath: P, componentType: 'Drive', fieldName: 'Speed', value: 1, prev: 0 }],
    ['unsetField', { nodePath: P, componentType: 'Drive', fieldName: 'Speed', prev: 1 }],
    ['transformNode', { nodePath: P, transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: T0, quaternion: [0, 0, 0, 1] } }],
    ['setCode', { nodePath: P, code: 'x', prev: undefined }],
    ['addNode', { nodePath: `${F}/N`, spec: spec(F) }],
    ['removeNode', { nodePath: P, spec: spec(F) }],
    ['addComponent', { nodePath: P, componentType: 'Sensor' }],
    ['removeComponent', { nodePath: P, componentType: 'Sensor' }],
    ['renameNode', { nodePath: P, name: 'Q', prevName: 'Part' }],
    ['deleteNode', { nodePath: P }],
    ['setNodeVisible', { nodePath: P, visible: false, prev: true }],
    ['setNodeTag', { nodePath: P, tag: 't' }],
    ['createNode', { nodePath: `${F}/New` }],
    ['reparentNode', { nodePath: P, newParentPath: F, prevParentPath: F }],
    ['setMaterial', { nodePaths: [P] }],
    ['replaceNodeGeometry', { nodePath: P }],
    ['separateMesh', { sourcePath: P }],
    ['mergeMesh', { rootPath: F, sourcePaths: [P] }],
    ['cloneNode', { sourcePath: P, nodePath: `${F}/Part_copy` }],
    ['importCad', { rootPath: `${F}/Cad` }],
  ];

  it.each(kinds)('%s inside a placement is stamped with its id', async (kind, body) => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp({ ...hdr(), kind, ...body } as unknown as RvOp);
    expect(ownersOf(w.doc.ops[w.doc.ops.length - 1])).toEqual(['A']);
  });

  it('an op outside every placement, a root-scene op and the placement ops themselves stay unstamped', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout', 'L', 1));
    await w.doc.applyOp({ ...hdr(), kind: 'setCamera', preset: null, prev: null });
    await w.doc.applyOp({ ...hdr(), kind: 'transformPlacement', placementId: 'A', position: [1, 0, 0], rotation: T0, scale: S1, prev: { position: T0, rotation: T0, scale: S1 } });
    for (const op of w.doc.ops) expect(ownersOf(op), op.kind).toEqual([undefined]);
    // The placement ops keep their TARGET in the same field — never read as an owner.
    expect((w.doc.ops[0] as { placement: PlacedComponent }).placement.id).toBe('A');
    expect((w.doc.ops[3] as { placementId: string }).placementId).toBe('A');
  });

  it('a node the op creates is owned through its parent; a missing target stays unstamped', () => {
    const w = makeWorld();
    w.layout.add(Object.assign(new Group(), { name: 'W', userData: { _layoutId: 'A' } })); w.reindex();
    expect(resolvePlacementOwner({ ...hdr(), kind: 'addNode', nodePath: 'Layout/W/New', spec: { parentPath: 'Layout/W' } } as unknown as RvPrimitiveOp, w.registry)).toBe('A');
    expect(resolvePlacementOwner(setF('Layout/Gone/X', 'L', 1) as RvPrimitiveOp, w.registry)).toBeUndefined();
    // Content still loading (only the record root exists): owned through the nearest existing ancestor.
    expect(resolvePlacementOwner(setF('Layout/W/Family/Part', 'L', 1) as RvPrimitiveOp, w.registry)).toBe('A');
    expect(resolvePlacementOwner(setF('Layout/W', 'L', 1) as RvPrimitiveOp, null)).toBeUndefined();
  });

  it('re-check #2: exact lookups only (real NodeRegistry) — a still-empty placeholder W[1] is not answered for by W1/Family', () => {
    const scene = new Scene();
    const layout = new Group(); layout.name = 'Layout'; scene.add(layout);
    const placeholder = Object.assign(new Group(), { name: 'W[1]', userData: { _layoutId: 'A' } });
    const other = Object.assign(new Group(), { name: 'W1', userData: { _layoutId: 'B' } });
    const family = Object.assign(new Group(), { name: 'Family' });
    other.add(family); layout.add(placeholder, other);
    const registry = new NodeRegistry();
    registry.registerNode('Layout', layout);
    registry.registerNode('Layout/W[1]', placeholder);
    registry.registerNode('Layout/W1', other);
    registry.registerNode('Layout/W1/Family', family);
    expect(registry.getNodeExact('Layout/W[1]/Family'), 'precondition: A has no Family yet').toBeNull();
    // The guessing lookup would answer with B's Family (the trap this test pins).
    expect(registry.getNode('Layout/W[1]/Family'), 'precondition: the guessing lookup answers for B').toBe(family);
    expect(resolvePlacementOwner(setF('Layout/W[1]/Family', 'Values', { L: 1 }) as RvPrimitiveOp, registry)).toBe('A');
    expect(resolvePlacementOwner(setF('Layout/W1/Family', 'Values', { L: 1 }) as RvPrimitiveOp, registry)).toBe('B');
    expect(resolvePlacementOwner(setF('Layout/W[1]', 'enabled', false) as RvPrimitiveOp, registry)).toBe('A');
  });

  it('nested reference roots carry no record id: their content belongs to the outer planner record', () => {
    const w = makeWorld();
    const outer = Object.assign(new Group(), { name: 'Machine', userData: { _layoutId: 'OUTER' } });
    const nested = Object.assign(new Group(), { name: 'Cell_1', userData: { _layoutNestedOf: 'OUTER', _layoutNestedId: 'cell-1' } });
    const slide = Object.assign(new Group(), { name: 'Slide' });
    nested.add(slide); outer.add(nested); w.layout.add(outer); w.reindex();
    expect(resolvePlacementOwner(setF('Layout/Machine/Cell_1/Slide', 'S', 1) as RvPrimitiveOp, w.registry)).toBe('OUTER');
    expect(resolvePlacementOwner(setF('Layout/Machine/Cell_1', 'enabled', false) as RvPrimitiveOp, w.registry)).toBe('OUTER');
  });
});

// ─── The fold (K3) ──────────────────────────────────────────────────────

describe('plan-2599 materialise skips the ops of a finally removed placement before the path fold', () => {
  it('customer sequence: place, setParams inside, remove -> nothing of it is left; the log states of undo/redo fold accordingly', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout/W/Family', 'Values', { L: 4321 }));
    await w.doc.applyOp({ ...hdr(), kind: 'transformNode', nodePath: 'Layout/W/Family/Part', transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: T0, quaternion: [0, 0, 0, 1] } });
    const beforeRemove = [...w.doc.ops];
    await unplace(w, 'A', 'W');
    const m = materialise(w.doc.ops);
    expect(m.overlay.nodes).toEqual({});
    expect(m.nodeTransforms).toEqual([]);
    expect(m.placements).toEqual([]);
    // Undo = the log without the remove: everything counts again.
    await w.doc.undo();
    expect(w.doc.ops).toEqual(beforeRemove);
    expect(materialise(w.doc.ops).overlay.nodes['Layout/W/Family']).toEqual({ ParametricComponent: { Values: { L: 4321 } } });
    expect(materialise(w.doc.ops).nodeTransforms.map((t) => t.nodePath)).toEqual(['Layout/W/Family/Part']);
    // Redo = removed again.
    await w.doc.redo();
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({});
    // A JSON round trip (draft, autosave) folds identically: the stamp is data.
    expect(materialise(JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[])).toEqual(materialise(w.doc.ops));
  });

  it('a later addPlacement of the same id brings the stamped edits back (the remove is no longer final)', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout/W/Family', 'Values', { L: 7 }));
    await unplace(w, 'A', 'W');
    await place(w, 'A', 'W');
    expect(materialise(w.doc.ops).overlay.nodes['Layout/W/Family']).toEqual({ ParametricComponent: { Values: { L: 7 } } });
  });

  it('name reuse: A edited, A renamed, B placed under the old name and edited, A removed -> B keeps its fields, A\'s leave', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 1));
    await w.doc.applyOp(setF('Layout/W/Family', 'X', 1));
    w.rename('A', 'W2');
    await w.doc.applyOp(setF('Layout/W2/Family', 'Y', 1));
    await place(w, 'B', 'W');
    expect(w.pathOf(w.roots.get('B')!), 'B took the free name').toBe('Layout/W');
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 2)); // overwrites A's L at the same path key
    await w.doc.applyOp(setF('Layout/W/Family', 'Z', 2)); // a field only B has
    await unplace(w, 'A', 'W2', 'Layout/W2'); // 6.10.1 writers also record the path
    expect(w.doc.ops.slice(1, 4).flatMap(ownersOf)).toEqual(['A', 'A', 'A']);
    expect(w.doc.ops.slice(5, 7).flatMap(ownersOf)).toEqual(['B', 'B']);
    const m = materialise(w.doc.ops);
    expect(m.overlay.nodes['Layout/W/Family']).toEqual({ ParametricComponent: { L: 2, Z: 2 } });
    expect(m.overlay.nodes['Layout/W2/Family']).toBeUndefined();
    expect(m.placements.map((p) => p.id)).toEqual(['B']);
  });

  it('name reuse the other way round: B\'s edit written BEFORE A\'s overwrite at the same key survives A\'s removal', () => {
    // Order matters for a path fold, not for the owner filter: A's later write is skipped, B's earlier one stays.
    const ops: RvOp[] = [
      { ...hdr(), kind: 'addPlacement', placement: record('B', 'W') },
      { ...setF('Layout/W/Family', 'L', 2), placementId: 'B' } as RvOp,
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'V') },
      { ...setF('Layout/W/Family', 'L', 9), placementId: 'A' } as RvOp,
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'V') },
    ];
    expect(materialise(ops).overlay.nodes['Layout/W/Family']).toEqual({ ParametricComponent: { L: 2 } });
  });

  it('review #2: re-add after a remove that RECORDS its path (the production remove, point-delete) keeps the stamped edit', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout/W/Family', 'Values', { L: 7 }));
    await w.doc.applyOp({ ...hdr(), kind: 'transformNode', nodePath: 'Layout/W/Family/Part', transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: T0, quaternion: [0, 0, 0, 1] } });
    await unplace(w, 'A', 'W', 'Layout/W');
    expect(materialise(w.doc.ops).overlay.nodes, 'removed for good: gone').toEqual({});
    await place(w, 'A', 'W');
    const m = materialise(w.doc.ops);
    expect(m.overlay.nodes).toEqual({ 'Layout/W/Family': { ParametricComponent: { Values: { L: 7 } } } });
    expect(m.nodeTransforms.map((t) => t.nodePath)).toEqual(['Layout/W/Family/Part']);
    expect(m.placements.map((p) => p.id)).toEqual(['A']);
  });

  it('review #2: mixed log (an unstamped 6.10.1 prefix, a stamped suffix), remove with path, re-add: only the unstamped part leaves by path', () => {
    const ops: RvOp[] = [
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
      setF('Layout/W/Family', 'Old', 1) as RvOp, // recorded by 6.10.1: no stamp
      { ...hdr(), kind: 'transformNode', nodePath: 'Layout/W/Family/Part', transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: T0, quaternion: [0, 0, 0, 1] } } as RvOp,
      { ...setF('Layout/W/Family', 'New', 2), placementId: 'A' } as RvOp, // recorded now
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), nodePath: 'Layout/W' },
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
    ];
    const m = materialise(ops);
    expect(m.overlay.nodes).toEqual({ 'Layout/W/Family': { ParametricComponent: { New: 2 } } });
    expect(m.nodeTransforms).toEqual([]);
  });

  it('review #2: mixed log, removed for good: the stamped part leaves by identity, the unstamped part by path; a live B at the same path keeps its stamped field', () => {
    const ops: RvOp[] = [
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
      setF('Layout/W/Family', 'Old', 1) as RvOp,
      { ...setF('Layout/W/Family', 'Mine', 2), placementId: 'A' } as RvOp,
      { ...hdr(), kind: 'addPlacement', placement: record('B', 'W') },
      { ...setF('Layout/W/Family', 'Theirs', 3), placementId: 'B' } as RvOp,
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), nodePath: 'Layout/W' },
    ];
    expect(materialise(ops).overlay.nodes).toEqual({ 'Layout/W/Family': { ParametricComponent: { Theirs: 3 } } });
  });

  it('review #2: an UNSTAMPED write over a stamped key makes the key unstamped again (foldable by the path)', () => {
    const ops: RvOp[] = [
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
      { ...setF('Layout/W/Family', 'L', 1), placementId: 'A' } as RvOp,
      setF('Layout/W/Family', 'L', 5) as RvOp,
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), nodePath: 'Layout/W' },
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
    ];
    // Old semantics for the unstamped last writer (the path fold drops it); the stamped earlier write was overwritten.
    expect(materialise(ops).overlay.nodes).toEqual({});
  });

  it('review #2: a legacy-only (6.10.1-style, unstamped) log is still cleaned by the recorded path, transforms included', () => {
    const ops: RvOp[] = [
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
      setF('Layout/W/Family', 'L', 1) as RvOp,
      setF('Layout/W/Family/Part', 'S', 2) as RvOp,
      { ...hdr(), kind: 'transformNode', nodePath: 'Layout/W/Family/Part', transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: T0, quaternion: [0, 0, 0, 1] } } as RvOp,
      setF('Layout/Other', 'K', 3) as RvOp,
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), nodePath: 'Layout/W' },
    ];
    const m = materialise(ops);
    expect(m.overlay.nodes).toEqual({ 'Layout/Other': { ParametricComponent: { K: 3 } } });
    expect(m.nodeTransforms).toEqual([]);
    expect(m.placements).toEqual([]);
  });

  it('base-file placement (D23): its removal is still a removed id; its stamped edits leave with it as well', () => {
    const ops: RvOp[] = [
      { ...setF('Layout/Cell_A/Slide', 'L', 1), placementId: 'plc-cell-a' } as RvOp,
      { ...hdr(), kind: 'removePlacement', placementId: 'plc-cell-a', placement: record('plc-cell-a', 'Cell_A') },
    ];
    const m = materialise(ops);
    expect(m.removedPlacementIds).toEqual(['plc-cell-a']);
    expect(m.overlay.nodes).toEqual({});
  });

  it('old logs without stamps fold exactly as before: by the recorded path when the remove carries one, untouched otherwise', () => {
    const legacy = (nodePath?: string): RvOp[] => [
      { ...hdr(), kind: 'addPlacement', placement: record('A', 'W') },
      setF('Layout/W/Family', 'L', 1) as RvOp,
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), ...(nodePath ? { nodePath } : {}) },
    ];
    expect(materialise(legacy('Layout/W')).overlay.nodes).toEqual({});
    expect(materialise(legacy()).overlay.nodes['Layout/W/Family']).toEqual({ ParametricComponent: { L: 1 } });
  });

  it('cold-cache placeholder: an edit on the placeholder root and one after the geometry swap share the owner and leave together', async () => {
    const w = makeWorld();
    const placeholder = Object.assign(new Group(), { name: 'W', userData: { _layoutId: 'A', _rvPlacementPending: true } });
    w.roots.set('A', placeholder);
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout/W', 'Tag', 'before-swap'));
    // The geometry arrives: the planner swaps the placeholder for the built root (same record id).
    placeholder.removeFromParent();
    const built = Object.assign(new Group(), { name: 'W', userData: { _layoutId: 'A' } });
    built.add(Object.assign(new Group(), { name: 'Family' }));
    w.roots.set('A', built); w.layout.add(built); w.reindex();
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 5));
    expect([...w.doc.ops.slice(1)].flatMap(ownersOf)).toEqual(['A', 'A']);
    await unplace(w, 'A', 'W');
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({});
  });
});

// ─── Capture timing (K5) and never re-resolving (K6) ─────────────────────

describe('plan-2599 the owner is captured once, before execution, and never resolved again', () => {
  it('K5: one composite that edits inside A and removes A stamps the edit with A, although A is gone when it is recorded', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(makeSceneComposite('Edit and delete', [
      setF('Layout/W/Family', 'Values', { L: 1 }),
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W') },
    ]));
    expect(w.registry.getNode('Layout/W/Family'), 'precondition: gone after execution').toBeNull();
    expect(ownersOf(w.doc.ops[1])).toEqual(['A', undefined]);
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({});
  });

  // Review #1: the owner of a child is the owner at the moment THAT child executes,
  // not the owner of the tree before the whole composite ran.
  const removeAPlaceBEdit = (): RvOp => makeSceneComposite('Replace and edit', [
    { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), nodePath: 'Layout/W' },
    { ...hdr(), kind: 'addPlacement', placement: record('B', 'W') },
    setF('Layout/W/Family', 'L', 900),
  ]);

  it('review #1: composite [remove A, place B under A\'s name, edit Layout/W/Family] -> the edit is B\'s and survives A\'s removal', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(removeAPlaceBEdit());
    expect(w.pathOf(w.roots.get('B')!), 'precondition: B took A\'s path').toBe('Layout/W');
    expect(ownersOf(w.doc.ops[1])).toEqual([undefined, undefined, 'B']);
    const m = materialise(w.doc.ops);
    expect(m.placements.map((p) => p.id)).toEqual(['B']);
    expect(m.overlay.nodes).toEqual({ 'Layout/W/Family': { ParametricComponent: { L: 900 } } });
    // A JSON round trip (draft, autosave) keeps it.
    expect(materialise(JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[]).overlay.nodes).toEqual(m.overlay.nodes);
    // Undo: back to A without the edit; redo: B with it — nothing resolved again.
    const asked = w.owner.mock.calls.length;
    await w.doc.undo();
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({});
    await w.doc.redo();
    expect(materialise(w.doc.ops).overlay.nodes).toEqual(m.overlay.nodes);
    expect(w.owner.mock.calls.length).toBe(asked);
  });

  it('review #1: the same composite through applyPlanned (the placement.setEnabled door)', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    expect(await w.doc.applyPlanned(() => ({ op: removeAPlaceBEdit(), result: 'ok' }))).toBe('ok');
    expect(ownersOf(w.doc.ops[1])).toEqual([undefined, undefined, 'B']);
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({ 'Layout/W/Family': { ParametricComponent: { L: 900 } } });
  });

  it('review #1: the same steps as three applyOps in one transaction -> one entry, the edit is B\'s', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.withTransaction('Replace and edit', async () => {
      await unplace(w, 'A', 'W', 'Layout/W');
      await place(w, 'B', 'W');
      await w.doc.applyOp(setF('Layout/W/Family', 'L', 900));
    });
    expect(w.doc.ops).toHaveLength(2);
    expect(ownersOf(w.doc.ops[1])).toEqual([undefined, undefined, 'B']);
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({ 'Layout/W/Family': { ParametricComponent: { L: 900 } } });
  });

  it('review #1: an edit BEFORE the structural children keeps the owner of the tree before the composite', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(makeSceneComposite('Edit, replace', [
      setF('Layout/W/Family', 'L', 1),
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W'), nodePath: 'Layout/W' },
      { ...hdr(), kind: 'addPlacement', placement: record('B', 'W') },
    ]));
    expect(ownersOf(w.doc.ops[1])).toEqual(['A', undefined, undefined]);
    const m = materialise(w.doc.ops);
    expect(m.overlay.nodes).toEqual({});
    expect(m.placements.map((p) => p.id)).toEqual(['B']);
  });

  it('re-check #1: composite [remove A, place B, edit a B-only node, remove B], then A re-added -> the edit is B\'s and leaves with B', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    // B's own content: a node A does not have.
    const b = record('B', 'W');
    const bRoot = new Group(); bRoot.name = 'W'; bRoot.userData._layoutId = 'B';
    const bOnly = new Group(); bOnly.name = 'BOnly'; bRoot.add(bOnly);
    w.roots.set('B', bRoot);
    const seen: Array<[string, string | undefined]> = [];
    w.owner.mockImplementation((op: RvPrimitiveOp) => {
      const id = resolvePlacementOwner(op, w.registry);
      seen.push([op.kind, id]);
      return id;
    });
    await w.doc.applyOp(makeSceneComposite('Replace, edit, remove', [
      { ...hdr(), kind: 'removePlacement', placementId: 'A', placement: record('A', 'W') },
      { ...hdr(), kind: 'addPlacement', placement: b },
      setF('Layout/W/BOnly', 'Values', { L: 900 }),
      { ...hdr(), kind: 'removePlacement', placementId: 'B', placement: b },
    ]));
    // Captured while it ran: B held the path then. Asked once, for that child only.
    expect(seen).toEqual([['setField', 'B']]);
    expect(ownersOf(w.doc.ops[1])).toEqual([undefined, undefined, 'B', undefined]);
    // The original A comes back: the edit must not ride along on A's path.
    await place(w, 'A', 'W');
    const m = materialise(w.doc.ops);
    expect(m.placements.map((p) => p.id)).toEqual(['A']);
    expect(Object.keys(m.overlay.nodes)).not.toContain('Layout/W/BOnly');
    expect(m.overlay.nodes).toEqual({});
    expect(materialise(JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[]).overlay.nodes).toEqual({});
  });

  it('K5 in a transaction: field then remove of the same owner, committed as one entry', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.withTransaction('Delete item', async () => {
      await w.doc.applyOp(setF('Layout/W/Family', 'L', 1));
      await unplace(w, 'A', 'W');
    });
    expect(w.doc.ops).toHaveLength(2);
    expect(ownersOf(w.doc.ops[1])).toEqual(['A', undefined]);
    expect(materialise(w.doc.ops).overlay.nodes).toEqual({});
  });

  it('K6 normal commit: A edited, A renamed, B under the old path edited, commit -> owners A and B, nothing re-resolved', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.withTransaction('Mixed', async () => {
      await w.doc.applyOp(setF('Layout/W/Family', 'L', 1));
      w.rename('A', 'W2');
      await place(w, 'B', 'W');
      await w.doc.applyOp(setF('Layout/W/Family', 'L', 2));
    });
    expect(ownersOf(w.doc.ops[1])).toEqual(['A', undefined, 'B']);
  });

  it('K6 keyed commit: a keyed chain does not fold B\'s write into A\'s setter of the same path', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await place(w, 'B', 'V');
    const sync = (v: number) => w.doc.withTransaction('Sync', async () => { await w.doc.applyOp(setF('Layout/W/Family', 'L', v)); }, { coalesce: { key: 'k', windowMs: 60_000 } });
    await sync(1);
    // Renamed in the tree (no op in between, so the keyed chain stays open): B now has A's old path.
    w.rename('A', 'W2'); w.rename('B', 'W');
    await sync(2);
    expect(w.doc.ops).toHaveLength(4);
    expect(ownersOf(w.doc.ops[2])).toEqual(['A']);
    expect(ownersOf(w.doc.ops[3])).toEqual(['B']);
  });

  it('K6 keyed commit of ONE owner still folds as before', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    const sync = (v: number) => w.doc.withTransaction('Sync', async () => { await w.doc.applyOp(setF('Layout/W/Family', 'L', v)); }, { coalesce: { key: 'k', windowMs: 60_000 } });
    await sync(1); await sync(2);
    expect(w.doc.ops).toHaveLength(2);
    expect(ownersOf(w.doc.ops[1])).toEqual(['A']);
  });

  it('K6 time-window coalescing: same path, different owners -> two entries; same owner -> one', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await place(w, 'B', 'V');
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 1, 5_000_000));
    const n = w.doc.ops.length;
    w.rename('A', 'W2'); w.rename('B', 'W');
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 2, 5_000_100));
    expect(w.doc.ops).toHaveLength(n + 1);
    expect(ownersOf(w.doc.ops[n - 1])).toEqual(['A']);
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 3, 5_000_200));
    expect(w.doc.ops, 'same owner, same field, in the window: merged').toHaveLength(n + 1);
    expect(ownersOf(w.doc.ops[w.doc.ops.length - 1])).toEqual(['B']);
  });

  it('undo, redo, replay and history restore never ask the resolver again', async () => {
    const w = makeWorld();
    await place(w, 'A', 'W');
    await w.doc.applyOp(setF('Layout/W/Family', 'L', 1));
    await unplace(w, 'A', 'W');
    const asked = w.owner.mock.calls.length;
    const frozen = w.doc.captureHistory();
    await w.doc.undo(); await w.doc.undo(); await w.doc.redo(); await w.doc.redo();
    w.doc.restoreHistory(frozen);
    const fresh = makeWorld();
    await fresh.doc.replayOps(JSON.parse(JSON.stringify(w.doc.ops)) as RvOp[]);
    expect(w.owner.mock.calls.length).toBe(asked);
    expect(fresh.owner).not.toHaveBeenCalled();
    expect(fresh.doc.ops.flatMap(ownersOf)).toEqual([undefined, 'A', undefined]);
    expect(materialise(fresh.doc.ops).overlay.nodes).toEqual({});
  });

  it('a document without a stamping hook (the asset lineage) records ops unchanged', async () => {
    const doc = new RvDocument({ id: 'a', name: 'A', mode: 'asset', executor: { applyForward: async () => {}, applyInverse: async () => {} } });
    const op = setF('Root/Part', 'L', 1);
    await doc.applyOp(op);
    expect(doc.ops[0]).toBe(op);
    expect('placementId' in doc.ops[0]).toBe(false);
  });
});

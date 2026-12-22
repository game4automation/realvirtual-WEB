// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 phase 2 (K4) — `WebPivot.MountHeight` is the START height of a part
 * in the layout planner. Priority, highest first: an explicit Y in the args
 * (also 0) > `onto` / port snap > MountHeight > Drop to surface. Drag, drag end
 * and live drag keep the current Y of a mounted part even with Drop to surface
 * on; a duplicate keeps its source's CURRENT height; the gizmo Y handle shows
 * when every selected part is mounted. A part without the field behaves as
 * before (R4).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Mesh, Object3D, Scene, Vector3 } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { findWebPivotMarker, webPivotMountHeight } from '../src/core/engine/rv-placement-pivot';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';
import { setupPlanner, internals, addElevatedSurface, flush } from './_layout-planner-async-harness';
import { group, uberMesh } from './fixtures/bake-fixture';
import { documentBytes } from './helpers/nested-placement-fixture';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp, RvSceneOp } from '../src/core/ops/rv-unified-ops';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import type { RVViewer } from '../src/core/rv-viewer';
import { entryPlaceArgs } from '../src/core/entry/planner-entry-arrival';

// plan-2592 1b follow-ups: the SceneStore singleton is a facade over a real RvDocument
// where a test installs one (cold cache); null elsewhere, as before.
const hs = vi.hoisted(() => ({ store: null as unknown, gate: null as Promise<void> | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => hs.store }));

// A port snap is simulated: the real matcher needs a snap-point registry.
const snap = vi.hoisted(() => ({ on: false }));
vi.mock('../src/plugins/snap-point/ghost-snap-match', async (load) => {
  const actual = await load<typeof import('../src/plugins/snap-point/ghost-snap-match')>();
  return {
    ...actual,
    findBestGhostSnap: ((...a: Parameters<typeof actual.findBestGhostSnap>) => (snap.on
      ? { targetSnap: { occupied: true, object3D: new Object3D() }, ghostSnap: { name: 'Snap-YN-test' } }
      : actual.findBestGhostSnap(...a))) as typeof actual.findBestGhostSnap,
    applyGhostSnapAlignment: ((node: Object3D, m: Parameters<typeof actual.applyGhostSnapAlignment>[1]) => {
      if (snap.on) { node.position.y = 0.7; return; }
      actual.applyGhostSnapAlignment(node, m);
    }) as typeof actual.applyGhostSnapAlignment,
  };
});

// plan-2592 phase 3 (1b carry-over): a builder refusal is simulated on demand.
const builder = vi.hoisted(() => ({ refuse: false }));
vi.mock('../src/core/hmi/placement-transform-op', async (load) => {
  const actual = await load<typeof import('../src/core/hmi/placement-transform-op')>();
  return {
    ...actual,
    buildPlacementTransformOp: ((...a: Parameters<typeof actual.buildPlacementTransformOp>) => (builder.refuse
      ? { op: null, refusal: 'test: the builder refuses this move' } as unknown as ReturnType<typeof actual.buildPlacementTransformOp>
      : actual.buildPlacementTransformOp(...a))) as typeof actual.buildPlacementTransformOp,
  };
});

const uber = new RVUberMaterial(false);
type Kind = 'mount' | 'pivot' | 'plain';
const entryOf = (kind: Kind) => ({ id: `mh-${kind}`, name: `MH ${kind}`, category: 'robot' as const, glbUrl: `blob:mh-${kind}` });
const MOUNT = entryOf('mount');
const PIVOT = entryOf('pivot');
const PLAIN = entryOf('plain');

/** `mount`: WebPivot with MountHeight 1250 mm; `pivot`: WebPivot without the field; `plain`: no marker. */
function asset(kind: Kind): Group {
  const root = group(`Asset-${kind}`);
  root.add(uberMesh(uber, 'Body', [0, -0.3, 0]));
  if (kind !== 'plain') {
    const marker = new Object3D();
    marker.name = 'Mount';
    marker.position.set(0, 0.2, 0);
    marker.userData.realvirtual = { WebPivot: kind === 'mount' ? { MountHeight: 1250 } : {} };
    root.add(marker);
  }
  return root;
}

type Gizmo = {
  onDraggingChanged: ((d: boolean) => void) | null; onChange: (() => void) | null; onDragEnd: (() => void) | null;
  yAxisEnabled: boolean;
};
type Snapshot = { selectedPaths: string[]; primaryPath: string | null };
type Priv = {
  _transformControls: Gizmo;
  _syncTransformControlsToSelection(s: Snapshot): void;
  _syncLayoutStoreToSelection(s: Snapshot): void;
  _clonePlacement(c: PlacedComponent): Promise<string | null>;
};

const planners: ReturnType<typeof setupPlanner>[] = [];
afterEach(() => { snap.on = false; builder.refuse = false; hs.store = null; hs.gate = null; for (const h of planners.splice(0)) h.plugin.dispose(); });

async function planner() {
  localStorage.clear();
  const h = setupPlanner();
  planners.push(h);
  const kindOf = (url: string): Kind => (url.endsWith('mount') ? 'mount' : url.endsWith('pivot') ? 'pivot' : 'plain');
  const loader = { loadAsync: async (url: string) => {
    if (hs.gate) await hs.gate; // a cold load that lands only when the test releases it
    return { scene: asset(kindOf(url)) };
  } } as unknown as GLTFLoader;
  h.plugin.placements.setModelCache(new ModelCache(loader, { uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }) }));
  const result = await loadGLB('layout.glb', new Scene(), {
    data: await documentBytes([]), referenceResolver: (async () => null) as never,
    deferPlacements: true, bakeRegistry: new BakeRegistry(),
    bakePickPort: createPickBuildPort({ createWorker: () => null }), loadKinematicsSidecar: false,
  });
  const v = h.viewer as unknown as Record<string, unknown>;
  h.viewer.scene.add(result.root);
  Object.assign(v, { currentModel: result.root, registry: result.registry, signalStore: result.signalStore,
    transportManager: result.transportManager });
  h.plugin.onModelLoaded(result, h.viewer as never);
  h.viewer.getPlugin.mockImplementation(((id?: string) => (id === 'layout-planner' ? h.plugin
    : id === 'snap-point' && snap.on ? { getRegistry: () => ({ size: 1 }) } : undefined)) as never);
  await h.plugin.whenPlacementsMaterialized();
  h.plugin.store.getSnapshot().catalogs.set('test', { entries: [MOUNT, PIVOT, PLAIN] } as never);
  h.plugin.store.setDropToSurface(true);
  const commands = new CommandRegistry();
  ensurePlannerCommandsRegistered(commands);
  const run = <T>(id: string, args: unknown) => commands.execute<T>(id, args, { origin: 'mcp', viewer: h.viewer as never });
  const priv = h.plugin as unknown as Priv;
  const rootOf = (id: string): Object3D => internals(h.plugin)._objectMap.get(id)!;
  const pivotY = (id: string): number => {
    const root = rootOf(id);
    root.updateMatrixWorld(true);
    return (findWebPivotMarker(root) ?? root).getWorldPosition(new Vector3()).y;
  };
  const record = (id: string) => h.plugin.store.getSnapshot().placed.find((p) => p.id === id)!;
  const select = (...ids: string[]): void => {
    const paths = ids.map((id) => h.viewer.registry.getPathForNode(rootOf(id))!);
    const s = { selectedPaths: paths, primaryPath: paths[0] ?? null };
    priv._syncTransformControlsToSelection(s);
    priv._syncLayoutStoreToSelection(s);
  };
  const place = async (entry: typeof MOUNT, args: Record<string, unknown> = {}): Promise<string> => {
    const r = await run<{ id: string }>('layout.place', { catalogId: entry.id, x: 1, z: 2, ...args });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return (r as { value: { id: string } }).value.id;
  };
  return { h, run, priv, rootOf, pivotY, record, select, place, gizmo: () => priv._transformControls };
}

describe('WebPivot.MountHeight — placement start height (plan-2592 K4)', () => {
  it('the field reads in metres; absent, zero or negative values mean 0 (R4)', () => {
    const marked = (data: Record<string, unknown>): Object3D => {
      const n = new Object3D(); n.userData.realvirtual = { WebPivot: data }; return n;
    };
    expect(webPivotMountHeight(marked({ MountHeight: 1250 }))).toBeCloseTo(1.25, 9);
    expect(webPivotMountHeight(marked({}))).toBe(0);
    expect(webPivotMountHeight(marked({ MountHeight: 0 }))).toBe(0);
    expect(webPivotMountHeight(marked({ MountHeight: -5 }))).toBe(0);
    expect(webPivotMountHeight(new Object3D())).toBe(0);
  });

  it('layout.place without y hangs a mounted part at MountHeight 1250 mm -> pivot y 1.25 m, also with a yaw', async () => {
    const p = await planner();
    const id = await p.place(MOUNT);
    expect(p.pivotY(id)).toBeCloseTo(1.25, 6);
    expect(p.record(id).position[1]).toBeCloseTo(1.25, 6);
    const turned = await p.place(MOUNT, { ry: 90 });
    expect(p.pivotY(turned)).toBeCloseTo(1.25, 6);
    expect(p.record(turned).rotation[1]).toBeCloseTo(90, 6);
  });

  it('an explicit y wins over MountHeight, including 0', async () => {
    const p = await planner();
    expect(p.pivotY(await p.place(MOUNT, { y: 0 }))).toBeCloseTo(0, 6);
    expect(p.pivotY(await p.place(MOUNT, { y: 0.4 }))).toBeCloseTo(0.4, 6);
    expect(p.pivotY(await p.place(MOUNT, { y: null }))).toBeCloseTo(1.25, 6);
  });

  it('onto wins over MountHeight (the surface height is used, MountHeight ignored)', async () => {
    const p = await planner();
    const belt = await p.place(PLAIN, { y: 0, x: 4, z: 0 });
    const beltRoot = p.rootOf(belt);
    beltRoot.updateMatrixWorld(true);
    // Its meshes act as the transport surface (the top of the belt body, 1 m).
    beltRoot.traverse((n) => {
      if (!(n as Mesh).isMesh) return;
      n.userData.realvirtual = { ...(n.userData.realvirtual ?? {}), TransportSurface: {} };
    });
    const r = await p.run<{ id: string; surfaceHeight: number }>('layout.place', { catalogId: MOUNT.id, x: 0, z: 0, onto: belt });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const v = (r as { value: { id: string; surfaceHeight: number } }).value;
    expect(v.surfaceHeight).toBeGreaterThan(0);
    expect(v.surfaceHeight).not.toBeCloseTo(1.25, 3);
    expect(p.pivotY(v.id)).toBeCloseTo(v.surfaceHeight, 6);
  });

  it('a part without the field keeps the floor placement; the UI place path (no y) uses MountHeight', async () => {
    const p = await planner();
    expect(p.pivotY(await p.place(PIVOT))).toBeCloseTo(0, 6);
    const plain = await p.place(PLAIN);
    expect(p.record(plain).position[1]).toBeCloseTo(0, 6);
    const ui = await p.h.plugin.placeComponent(MOUNT, [3, null, 3]);
    expect(p.pivotY(ui)).toBeCloseTo(1.25, 6);
    const direct = await p.h.plugin.placeComponent(MOUNT, [3, 0.25, 3]);
    expect(p.pivotY(direct)).toBeCloseTo(0.25, 6);
  });

  it('ghost / draft: a mounted part hangs at MountHeight; a part without the field still drops to the surface', async () => {
    const p = await planner();
    addElevatedSurface(p.h.viewer, { y: 0.5 });
    await p.place(MOUNT, { x: -8, z: -8 }); // warm the bake so the draft is the real part
    const d = internals(p.h.plugin);
    await d._startDraft(MOUNT);
    expect(d._moveDraft(2, 3)).toBe(true);
    expect(d._draft!.node.position.y).toBeCloseTo(1.25, 6);
    const id = await d._commitDraft(MOUNT, [2, 3]);
    expect(p.record(id!).position[1]).toBeCloseTo(1.25, 6);

    await p.place(PIVOT, { x: -6, z: -6, y: 3 });
    await d._startDraft(PIVOT);
    d._moveDraft(5, -4); // away from the hanging part committed above
    expect(d._draft!.node.position.y, 'Drop to surface as before').toBeCloseTo(0.5, 6);
    d._cancelDraft();
  });

  it('ghost / draft: a port snap wins over MountHeight', async () => {
    const p = await planner();
    await p.place(MOUNT, { x: -8, z: -8 });
    const d = internals(p.h.plugin);
    await d._startDraft(MOUNT);
    snap.on = true;
    d._moveDraft(2, 3);
    expect(d._draft!.node.position.y).toBeCloseTo(0.7, 6);
    snap.on = false;
    d._moveDraft(2, 3);
    expect(d._draft!.node.position.y).toBeCloseTo(1.25, 6);
    d._cancelDraft();
  });

  it('drag, live drag and drag end with Drop to surface on keep the height of a mounted part', async () => {
    const p = await planner();
    addElevatedSurface(p.h.viewer, { y: 0.5 });
    const id = await p.place(MOUNT);
    p.select(id);
    const g = p.gizmo();
    const root = p.rootOf(id);
    g.onDraggingChanged!(true);
    root.position.x += 1;
    g.onChange!();
    expect(root.position.y, 'live drag').toBeCloseTo(1.25, 6);
    g.onDraggingChanged!(false);
    g.onDragEnd!();
    await flush();
    expect(root.position.y, 'drag end').toBeCloseTo(1.25, 6);
    expect(p.record(id).position[1]).toBeCloseTo(1.25, 6);
    expect(p.record(id).position[0]).toBeCloseTo(2, 6);
  });

  it('a part without the field still drops on drag end (unchanged behaviour)', async () => {
    const p = await planner();
    addElevatedSurface(p.h.viewer, { y: 0.5 });
    const id = await p.place(PIVOT, { y: 3 });
    p.select(id);
    const g = p.gizmo();
    g.onDraggingChanged!(true);
    p.rootOf(id).position.x += 1;
    g.onChange!();
    g.onDraggingChanged!(false);
    g.onDragEnd!();
    await flush();
    expect(p.rootOf(id).position.y).toBeCloseTo(0.5, 6);
  });

  it('a duplicate keeps the CURRENT height of its source, not the library value', async () => {
    const p = await planner();
    addElevatedSurface(p.h.viewer, { y: 0.5 });
    const id = await p.place(MOUNT);
    const moved = await p.run('layout.move', { id, x: 1, y: 2, z: 2 });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    await flush();
    expect(p.record(id).position[1]).toBeCloseTo(2, 6);
    const copy = await p.priv._clonePlacement(p.record(id));
    expect(copy).not.toBeNull();
    expect(p.rootOf(copy!).position.y).toBeCloseTo(2, 6);
    expect(p.record(copy!).position[1]).toBeCloseTo(2, 6);
  });

  it('gizmo Y handle: shown when every selected part is mounted, hidden for a plain or mixed selection while drop is on', async () => {
    const p = await planner();
    const a = await p.place(MOUNT, { x: 0 });
    const b = await p.place(MOUNT, { x: 3 });
    const plain = await p.place(PIVOT, { x: 6 });
    p.select(a);
    expect(p.gizmo().yAxisEnabled, 'single mounted').toBe(true);
    p.select(plain);
    expect(p.gizmo().yAxisEnabled, 'single plain, drop on').toBe(false);
    p.select(a, b);
    expect(p.gizmo().yAxisEnabled, 'all mounted').toBe(true);
    p.select(a, plain);
    expect(p.gizmo().yAxisEnabled, 'mixed, drop on').toBe(false);
    // The drop-toggle subscription lives in the active planner; re-sync the selection instead.
    p.h.plugin.store.setDropToSurface(false);
    p.select(a, plain);
    expect(p.gizmo().yAxisEnabled, 'mixed, drop off').toBe(true);
    p.h.plugin.store.setDropToSurface(true);
    p.select(a, plain);
    expect(p.gizmo().yAxisEnabled, 'mixed, drop back on').toBe(false);
  });

  it('a mixed multi-selection is not dropped live (the mounted member keeps its height)', async () => {
    const p = await planner();
    addElevatedSurface(p.h.viewer, { y: 0.5 });
    const a = await p.place(MOUNT, { x: 0 });
    const b = await p.place(PIVOT, { x: 3, y: 2 });
    p.select(a, b);
    const g = p.gizmo();
    g.onDraggingChanged!(true);
    g.onChange!();
    g.onDraggingChanged!(false);
    g.onDragEnd!();
    await flush();
    expect(p.pivotY(a)).toBeCloseTo(1.25, 6);
    expect(p.pivotY(b)).toBeCloseTo(2, 6);
  });

  it('planner entry: a part link places without y (entryPlaceArgs) — a mounted part hangs at MountHeight, others stand on the floor', async () => {
    const p = await planner();
    const args = entryPlaceArgs(MOUNT.id, 'lib');
    expect('y' in args).toBe(false);
    // The library qualifier is resolved by the entry flow; the height rule is the command's.
    const mounted = await p.run<{ id: string }>('layout.place', { ...args, libraryProjectId: undefined });
    expect(mounted.ok, JSON.stringify(mounted)).toBe(true);
    const mountedId = (mounted as { value: { id: string } }).value.id;
    expect(p.pivotY(mountedId)).toBeCloseTo(1.25, 6);
    expect(p.record(mountedId).position[1]).toBeCloseTo(1.25, 6);
    const plain = await p.run<{ id: string }>('layout.place', { ...entryPlaceArgs(PIVOT.id, 'lib'), libraryProjectId: undefined, x: 4 });
    expect(plain.ok, JSON.stringify(plain)).toBe(true);
    expect(p.pivotY((plain as { value: { id: string } }).value.id)).toBeCloseTo(0, 6);
  });
});

// ─── plan-2592 1b follow-up: cold cache ────────────────────────────────────

function installHistory(viewer: unknown): RvDocument {
  const reg = (viewer as { registry: { getNode(p: string): Object3D | null | undefined } }).registry;
  const ctx = { viewer: viewer as RVViewer };
  const doc = new RvDocument({
    id: 'plan-2592-mount-cold', name: 'cold', mode: 'scene',
    executor: {
      applyForward: (op: RvOp) => applyForward(op as RvSceneOp, ctx),
      applyInverse: (op: RvOp) => applyInverse(op as RvSceneOp, ctx),
      resolveNode: (path: string) => reg.getNode(path) ?? null,
    },
  });
  hs.store = {
    applyOp: (op: RvOp) => doc.applyOp(op),
    applyPlanned: <T>(plan: () => { op: RvOp | null; result: T }, o?: { ownEntry?: boolean }) => doc.applyPlanned(plan, o),
    withTransaction: <T>(label: string, fn: () => T | Promise<T>, o?: Parameters<RvDocument['withTransaction']>[2]) =>
      doc.withTransaction(label, fn, o),
    undo: () => doc.undo(), redo: () => doc.redo(),
    canUndo: () => doc.canUndo(), canRedo: () => doc.canRedo(),
    describeUndo: () => doc.describeUndo(), describeRedo: () => doc.describeRedo(),
    subscribe: () => () => {},
    document: doc,
  };
  return doc;
}

/** Poll (timers + microtasks) until `cond` holds; the pending load and the follow-up job are async. */
async function until(cond: () => boolean, label: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${label}`);
    await flush();
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

describe('WebPivot.MountHeight — cold cache drop (plan-2592 1b follow-up)', () => {
  async function coldDrop(entry: typeof MOUNT) {
    const p = await planner();
    const doc = installHistory(p.h.viewer);
    let release!: () => void;
    hs.gate = new Promise<void>((r) => { release = r; });
    const d = internals(p.h.plugin);
    await d._startDraft(entry);
    d._moveDraft(2, 3);
    // The placeholder has no WebPivot marker yet: the drop decides the height (floor).
    expect(d._draft!.node.position.y).toBeCloseTo(0, 6);
    const id = (await d._commitDraft(entry, [2, 3]))!;
    expect(id).toBeTruthy();
    await until(() => doc.opCount === 1, 'the addPlacement op');
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
    const swapped = () => !(p.rootOf(id).userData as Record<string, unknown>)._rvPendingPlaceholder;
    return { p, doc, id, release, swapped };
  }

  it('a mounted part dropped as a placeholder is raised to MountHeight on the swap — ONE undo step of its own', async () => {
    const { p, doc, id, release, swapped } = await coldDrop(MOUNT);
    release();
    await until(() => swapped() && doc.opCount === 2, 'swap + follow-up move');
    await doc.whenIdle?.();
    expect(p.record(id).position[1]).toBeCloseTo(1.25, 6);
    expect(p.record(id).position[0]).toBeCloseTo(2, 6);
    expect(p.pivotY(id)).toBeCloseTo(1.25, 6);
    expect(doc.describeUndo()).toContain('Mount');
    await doc.undo(); await flush();
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
    expect(p.rootOf(id).position.y).toBeCloseTo(0, 6);
    expect(doc.opCount).toBe(1);
    await doc.redo(); await flush();
    expect(p.pivotY(id)).toBeCloseTo(1.25, 6);
  });

  it('a part without MountHeight gets no follow-up move', async () => {
    const { p, doc, id, release, swapped } = await coldDrop(PIVOT);
    release();
    await until(swapped, 'swap');
    await new Promise<void>((r) => setTimeout(r, 30)); await flush();
    expect(doc.opCount).toBe(1);
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
  });

  it('a height set after the drop (before the swap) wins: no follow-up move', async () => {
    const { p, doc, id, release, swapped } = await coldDrop(MOUNT);
    const moved = await p.run('layout.move', { id, x: 2, y: 0.4, z: 3 });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    await until(() => doc.opCount === 2, 'the explicit move');
    release();
    await until(swapped, 'swap');
    await new Promise<void>((r) => setTimeout(r, 30)); await flush();
    expect(doc.opCount).toBe(2);
    expect(p.record(id).position[1]).toBeCloseTo(0.4, 6);
  });

  // plan-2592 phase 3 (1b carry-over, Codex review p1b3 finding 2): only an APPLIED
  // height change decides the height. A refused one applied nothing: the mount follows.
  it('a height move the builder refuses while the mount is pending: the mount still happens', async () => {
    const { p, doc, id, release, swapped } = await coldDrop(MOUNT);
    builder.refuse = true;
    const moved = await p.run('layout.move', { id, x: 2, y: 0.4, z: 3 });
    expect(moved.ok).toBe(false);
    builder.refuse = false;
    expect(doc.opCount).toBe(1);
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
    release();
    await until(() => swapped() && doc.opCount === 2, 'swap + follow-up mount');
    await doc.whenIdle?.();
    expect(doc.describeUndo()).toContain('Mount');
    expect(p.record(id).position[1]).toBeCloseTo(1.25, 6);
    expect(p.pivotY(id)).toBeCloseTo(1.25, 6);
  });

  it('a height move a document guard refuses while the mount is pending: the mount still happens', async () => {
    const { p, doc, id, release, swapped } = await coldDrop(MOUNT);
    const off = doc.addOpGuard(() => new Error('test: the document guard refuses this edit'));
    const moved = await p.run('layout.move', { id, x: 2, y: 0.4, z: 3 });
    expect(moved.ok).toBe(false);
    off();
    expect(doc.opCount).toBe(1);
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
    release();
    await until(() => swapped() && doc.opCount === 2, 'swap + follow-up mount');
    await doc.whenIdle?.();
    expect(doc.describeUndo()).toContain('Mount');
    expect(p.record(id).position[1]).toBeCloseTo(1.25, 6);
    expect(p.pivotY(id)).toBeCloseTo(1.25, 6);
  });

  // plan-2592 1b fix round (Codex review p1b2, finding 2): the mount decides in its
  // EXECUTING queue slot, from the committed state then — never from a pose frozen
  // when the geometry swapped in.
  const settle = async (doc: RvDocument): Promise<void> => {
    await new Promise<void>((r) => setTimeout(r, 30)); await flush(); await doc.whenIdle?.(); await flush();
  };
  /** Cold drop, then a foreign transaction is open when the geometry swaps in: the mount job waits behind it. */
  async function mountWaiting() {
    const c = await coldDrop(MOUNT);
    const token = c.doc.beginTransaction('Foreign edit');
    c.release();
    await until(c.swapped, 'swap');
    await settle(c.doc);
    // Waiting: nothing booked yet.
    expect(c.doc.opCount).toBe(1);
    expect(c.p.record(c.id).position[1]).toBeCloseTo(0, 6);
    return { ...c, token };
  }

  it('(1b fix 2) the height is set to 0.4 m INSIDE the transaction the mount waits behind: the mount does not overwrite it', async () => {
    const { p, doc, id, token } = await mountWaiting();
    // Folds into the open foreign transaction (the documented limit).
    const moved = await p.run('layout.move', { id, x: 2, y: 0.4, z: 3 });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    await doc.endTransaction(token);
    await settle(doc);
    expect(doc.opCount).toBe(2);
    expect(doc.describeUndo()).not.toContain('Mount');
    expect(p.record(id).position[1]).toBeCloseTo(0.4, 6);
    expect(p.rootOf(id).position.y).toBeCloseTo(0.4, 6);
  });

  it('(1b fix 2) a height set while waiting and taken back again (transaction aborted) still counts: no mount', async () => {
    const { p, doc, id, token } = await mountWaiting();
    const moved = await p.run('layout.move', { id, x: 2, y: 0.4, z: 3 });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    await doc.abortTransaction(token);
    await settle(doc);
    expect(doc.opCount).toBe(1);
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
  });

  it('(1b fix 2) only X/Z changed while waiting: the mount raises to MountHeight at the CURRENT X/Z', async () => {
    const { p, doc, id, token } = await mountWaiting();
    const moved = await p.run('layout.move', { id, x: 4, y: 0, z: 5 });
    expect(moved.ok, JSON.stringify(moved)).toBe(true);
    await doc.endTransaction(token);
    await until(() => doc.opCount === 3, 'the mount after the transaction');
    await settle(doc);
    expect(doc.describeUndo()).toContain('Mount');
    const at = (): number[] => p.record(id).position.map((v) => Math.round(v * 1e6) / 1e6);
    expect(at()).toEqual([4, 1.25, 5]);
    expect(p.pivotY(id)).toBeCloseTo(1.25, 6);
    // Its own undo step: undo leaves the X/Z move standing.
    await doc.undo(); await settle(doc);
    expect(at()).toEqual([4, 0, 5]);
  });

  it('(1b fix 2) the placement is removed while the mount waits: nothing is booked for it', async () => {
    const { p, doc, id, token } = await mountWaiting();
    const removed = await p.run('layout.remove', { id });
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    await doc.endTransaction(token);
    await settle(doc);
    expect(p.h.plugin.store.getSnapshot().placed.find((c) => c.id === id)).toBeUndefined();
    expect(doc.describeUndo() ?? '').not.toContain('Mount');
    expect(doc.opCount).toBe(2);
  });

  it('(1b fix 2) the drop is undone while the mount waits: no mount, and redo restores the drop height', async () => {
    const { p, doc, id, token } = await mountWaiting();
    await doc.undo();
    await settle(doc);
    expect(doc.opCount).toBe(0);
    await doc.endTransaction(token);
    await settle(doc);
    expect(doc.opCount).toBe(0);
    expect(p.h.plugin.store.getSnapshot().placed.find((c) => c.id === id)).toBeUndefined();
    await doc.redo();
    await settle(doc);
    expect(doc.opCount).toBe(1);
    expect(p.record(id).position[1]).toBeCloseTo(0, 6);
  });

  it('(1b fix 2) the model changes while the mount waits: nothing is booked', async () => {
    const { p, doc, token } = await mountWaiting();
    p.h.plugin.onModelCleared(p.h.viewer as never);
    await doc.endTransaction(token);
    await settle(doc);
    expect(doc.opCount).toBe(1);
    expect(doc.describeUndo() ?? '').not.toContain('Mount');
  });
});

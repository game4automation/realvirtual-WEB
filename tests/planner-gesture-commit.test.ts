// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupPlanner, internals, flush, GLB_ENTRY } from './_layout-planner-async-harness';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { EventEmitter } from '../src/core/rv-events';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import type { RVViewer } from '../src/core/rv-viewer';
import type { FloorGizmo } from '../src/plugins/layout-planner/floor-gizmo';
import type { MultiSelectPivot } from '../src/plugins/layout-planner/multi-select-pivot';
import { createVariantEditTarget } from '../src/core/variants/rv-variant-edit-target';
import { VariantStore } from '../src/core/variants/rv-variant-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';

const singleton = vi.hoisted(() => ({ store: null as SceneStore | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => singleton.store }));
const cleanups: (() => void)[] = [];
afterEach(() => {
  setActiveEditTarget(null);
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  singleton.store = null;
  vi.restoreAllMocks();
  localStorage.removeItem('rv-layout-autosave');
});

// Reuse the async-placement harness and command fixture from planner-commands-undo;
// replace only its inert event seam with the production synchronous emitter.
async function boot(count = 1) {
  localStorage.removeItem('rv-layout-autosave');
  const h = setupPlanner();
  const viewer = h.viewer as unknown as RVViewer;
  const events = new EventEmitter();
  h.viewer.on.mockImplementation(events.on.bind(events) as never);
  h.viewer.emit.mockImplementation(events.emit.bind(events) as never);
  const lookup = h.viewer.getPlugin.getMockImplementation();
  h.viewer.getPlugin.mockImplementation(((id?: string) => id === 'layout-planner' ? h.plugin : lookup?.(id)) as never);
  const privatePlanner = h.plugin as unknown as {
    _installLayoutTransformListener(v: RVViewer): void;
    _transformControls: FloorGizmo;
    _multiSelectPivot: MultiSelectPivot;
  };
  privatePlanner._installLayoutTransformListener(viewer);
  h.store.addCatalogDirect('test://gesture', { version: '1.0', name: 'gesture', entries: [GLB_ENTRY] });
  await internals(h.plugin)._catalogsLoaded;
  await flush();
  const reg = new CommandRegistry();
  ensurePlannerCommandsRegistered(reg);
  for (let i = 0; i < count; i++) {
    const result = await reg.execute('layout.place', { catalogId: GLB_ENTRY.id, x: i * 2, y: 0, z: 0, onto: null }, { origin: 'ui', viewer });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  }
  await flush();
  const ids = h.store.getSnapshot().placed.map(p => p.id);
  expect(ids).toHaveLength(count);
  const nodes = ids.map(id => h.plugin.getPlacedRootById(id)!);
  const scene = new SceneStore(viewer);
  singleton.store = scene;
  cleanups.push(() => { h.plugin.dispose(); scene.dispose(); events.removeAllListeners(); });
  // Both doors delegate to the REAL queue/executor. Planner transforms run as jobs of the
  // serial placement-transform channel (plan-2592), which plans its op in the queue slot
  // (applyPlanned); other writers use applyOp. A step's op is read from the document.
  const applyOp = vi.spyOn(scene, 'applyOp');
  const applyPlanned = vi.spyOn(scene, 'applyPlanned');
  const apply = { count: () => applyOp.mock.calls.length + applyPlanned.mock.calls.length };
  const save = vi.spyOn(h.store, 'autoSave'); // delegates to real persistence
  h.store.setDropToSurface(false);
  h.store.selectComponent(ids[0]);
  const tc = privatePlanner._transformControls;
  tc.attach(nodes[0]);
  const idle = async () => { await scene.document.whenIdle(); await flush(); };
  const drag = (x: number, drop = false, finish = false) => {
    h.store.setDropToSurface(drop);
    tc.onDraggingChanged!(true);
    nodes[0].position.set(x, drop ? 5 : 0, 0);
    nodes[0].updateMatrixWorld(true);
    if (finish) {
      // Exercise FloorGizmo's real finish implementation, including callback order.
      (tc as unknown as { _endDrag(): void })._endDrag();
    } else {
      tc.onDraggingChanged!(false);
      tc.onDragEnd!();
    }
  };
  const external = (x: number) => {
    const path = viewer.registry!.getPathForNode(nodes[0]);
    expect(path).toBeTruthy();
    nodes[0].position.x = x; // inspector/dialog applies preview before notifying
    viewer.emit('layout-transform-update', { path, position: [x, 0, 0], rotation: [0, 0, 0] });
  };
  return { h, viewer, reg, scene, ids, nodes, tc, privatePlanner, apply, save, idle, drag, external };
}

describe('2543a: real planner gestures commit exactly one document step', () => {
  it('single drag applies one one-child composite, saves once, and undo/redo restore the pose', async () => {
    const b = await boot();
    const before = b.nodes[0].position.clone();
    b.drag(3); await b.idle();
    expect(b.apply.count()).toBe(1);
    expect(b.scene.document.ops[0]).toMatchObject({ kind: 'composite', ops: [{ kind: 'transformPlacement', placementId: b.ids[0] }] });
    expect(b.scene.document.opCount).toBe(1);
    expect(b.save).toHaveBeenCalledTimes(1);
    expect(b.h.store.getSnapshot().placed[0].position).toEqual([3, 0, 0]);
    await b.scene.undo(); await b.idle();
    expect(b.nodes[0].position.toArray()).toEqual(before.toArray());
    expect(b.scene.document.canUndo()).toBe(false);
    await b.scene.redo(); await b.idle();
    expect(b.nodes[0].position.toArray()).toEqual([3, 0, 0]);
  });

  it('three selected objects apply one three-child composite, save once, and undo/redo move all three', async () => {
    const b = await boot(3);
    const before = b.nodes.map(n => n.position.toArray());
    // Production route: the planner creates the pivot lazily on selection sync (index.ts _syncTransformControlsToSelection).
    (b.h.plugin as unknown as { _syncTransformControlsToSelection(s: { selectedPaths: string[] }): void })
      ._syncTransformControlsToSelection({ selectedPaths: b.nodes.map(n => b.viewer.registry!.getPathForNode(n)!) });
    const pivot = b.privatePlanner._multiSelectPivot;
    expect(pivot?.memberCount).toBe(3);
    pivot.parkMembers();
    b.tc.target!.position.x += 3;
    b.tc.target!.updateMatrixWorld(true);
    pivot.writeTransformsOnDragEnd();
    await b.idle();
    expect(b.apply.count()).toBe(1);
    const op = b.scene.document.ops[0];
    expect(op.kind).toBe('composite');
    if (op.kind !== 'composite') throw new Error('Expected gesture composite');
    expect(op.ops).toHaveLength(3);
    expect(op.ops.map(o => o.kind)).toEqual(['transformPlacement', 'transformPlacement', 'transformPlacement']);
    expect(b.scene.document.ops).toHaveLength(1);
    expect(b.save).toHaveBeenCalledTimes(1);
    const after = before.map(([x, y, z]) => [x + 3, y, z]);
    expect(b.h.store.getSnapshot().placed.map(p => p.position)).toEqual(after);
    await b.scene.undo(); await b.idle();
    expect(b.nodes.map(n => n.position.toArray())).toEqual(before);
    await b.scene.redo(); await b.idle();
    expect(b.nodes.map(n => n.position.toArray())).toEqual(after);
  });

  for (const finish of [false, true]) it(`drop-to-surface via ${finish ? 'FloorGizmo finish' : 'gizmo callbacks'} commits the lowered pose once`, async () => {
    const b = await boot();
    b.drag(3, true, finish); await b.idle();
    expect(b.apply.count()).toBe(1);
    expect(b.save).toHaveBeenCalledTimes(1);
    expect(b.scene.document.opCount).toBe(1);
    expect(b.nodes[0].position.y).toBeCloseTo(0, 5); // placements use the production bottom-centred pivot
    expect(b.h.store.getSnapshot().placed[0].position[1]).toBeCloseTo(0, 5);
    await b.scene.undo(); await b.idle();
    expect(b.nodes[0].position.x).toBe(0);
    await b.scene.redo(); await b.idle();
    expect(b.nodes[0].position.y).toBeCloseTo(0, 5);
  });

  for (const queued of [false, true]) it(`${queued ? 'two gestures queued without awaiting either applyOp' : 'two fast completed gestures'} retain two steps and undo/redo per gesture`, async () => {
    const b = await boot();
    vi.spyOn(Date, 'now').mockReturnValue(123456); // strictly inside COALESCE_WINDOW_MS
    b.drag(2);
    if (!queued) await b.idle();
    b.drag(4); // no await of the first applyOp in the queued case
    await b.idle();
    expect(b.scene.document.opCount).toBe(2);
    expect(b.apply.count()).toBe(2);
    expect(b.save).toHaveBeenCalledTimes(2);
    await b.scene.undo(); await b.idle(); expect(b.nodes[0].position.x).toBe(2);
    await b.scene.undo(); await b.idle(); expect(b.nodes[0].position.x).toBe(0);
    await b.scene.redo(); await b.idle(); expect(b.nodes[0].position.x).toBe(2);
    await b.scene.redo(); await b.idle(); expect(b.nodes[0].position.x).toBe(4);
  });

  it('drag then external transform within the coalesce window retains two steps, external undo first', async () => {
    const b = await boot(); vi.spyOn(Date, 'now').mockReturnValue(123456);
    b.drag(2); await b.idle(); b.external(4); await b.idle();
    expect(b.scene.document.opCount).toBe(2);
    await b.scene.undo(); await b.idle(); expect(b.nodes[0].position.x).toBe(2);
    await b.scene.undo(); await b.idle(); expect(b.nodes[0].position.x).toBe(0);
  });

  for (const move of [false, true]) it(`${move ? 'moveById' : 'single drag'} notifies a subscriber once without persistence re-entry`, async () => {
    const b = await boot(); const subscriber = vi.fn();
    b.viewer.on('layout-transform-update', subscriber);
    if (move) expect(await b.h.plugin.moveById(b.ids[0], [3, 0, 0], [0, 0, 0])).toBe(true);
    else b.drag(3);
    await b.idle();
    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(b.apply.count()).toBe(1); expect(b.save).toHaveBeenCalledTimes(1);
    expect(b.scene.document.opCount).toBe(1);
  });

  it('SetPositionDialog write path: external layout-transform-update persists one op and one autosave', async () => {
    // src/core/hmi/SetPositionDialog.tsx:159 writes only via layout-transform-update;
    // the dialog's preview + event write path is exercised without mounting React.
    const b = await boot(); b.external(3); await b.idle();
    expect(b.apply.count()).toBe(1); expect(b.save).toHaveBeenCalledTimes(1);
    expect(b.scene.document.opCount).toBe(1);
    expect(b.h.store.getSnapshot().placed[0].position).toEqual([3, 0, 0]);
  });

  it('layout.move dispatch is one history step and one autosave', async () => {
    const b = await boot();
    const result = await b.reg.execute('layout.move', { id: b.ids[0], x: 3, y: 0, z: 0, rx: null, ry: null, rz: null }, { origin: 'mcp', viewer: b.viewer });
    expect(result.ok, JSON.stringify(result)).toBe(true); await b.idle();
    expect(b.scene.document.opCount).toBe(1); expect(b.save).toHaveBeenCalledTimes(1);
  });

  it('path-group moveById transaction is one step, saves once per moveById, and notifies once per placement; undo restores both', async () => {
    const b = await boot(2);
    const before = b.nodes.map(n => n.position.toArray());
    const subscriber = vi.fn();
    b.viewer.on('layout-transform-update', subscriber);
    // The existing harness has no PathNetworkInteraction pointer/network rig.
    // Mirror its inOneStep transaction at path-network-interaction.ts:708-712
    // and its real planner.moveById fallback at :1476-1488, without a parallel rig.
    await b.scene.withTransaction('Path verb: move selection', async () => {
      expect(await b.h.plugin.moveById(b.ids[0], [3, 0, 0], [0, 0, 0])).toBe(true);
      expect(await b.h.plugin.moveById(b.ids[1], [5, 0, 0], [0, 0, 0])).toBe(true);
    });
    await b.idle();
    expect(b.scene.document.opCount).toBe(1);
    expect(b.nodes.map(n => n.position.toArray())).toEqual([[3, 0, 0], [5, 0, 0]]);
    expect(b.h.store.getSnapshot().placed.map(p => p.position)).toEqual([[3, 0, 0], [5, 0, 0]]);
    // Festlegung 7: moveById saves once itself; its own notification no longer re-enters the persistence
    // listener (unchanged main saves a second time there -> 4; red first).
    expect(b.save).toHaveBeenCalledTimes(2);
    expect(subscriber).toHaveBeenCalledTimes(2);
    expect(subscriber.mock.calls.map(([event]) => event.path)).toEqual(
      b.nodes.map(n => b.viewer.registry!.getPathForNode(n)),
    );
    await b.scene.undo(); await b.idle();
    expect(b.nodes.map(n => n.position.toArray())).toEqual(before);
    expect(b.h.store.getSnapshot().placed.map(p => p.position)).toEqual(before);
    expect(b.scene.document.canUndo()).toBe(false);
  });

  for (const followingEdit of [false, true]) it(`variant drag ${followingEdit ? 'then ordinary rotation retains separate steps' : 'adds exactly one scene journal step and remains one Base step after disposal'}`, async () => {
    const b = await boot();
    vi.spyOn(Date, 'now').mockReturnValue(123456);
    b.external(1); await b.idle(); // Base edit before activation: floor must isolate it.
    const variants = new VariantStore({
      apply: async () => ({ ok: true, written: [], unresolved: [], captured: [] }),
      readBase: () => ({ kind: 'value', value: 10 }),
    });
    const created = variants.create('Gesture');
    expect(created.ok).toBe(true);
    if (!created.ok || !created.id) throw new Error('Variant creation failed');
    expect((await variants.activate(created.id)).ok).toBe(true);
    const values = structuredClone(variants.snapshot());
    const messages = vi.fn();
    const target = createVariantEditTarget({
      store: variants, variantId: created.id, host: {}, check: () => ({ ok: true }),
      historyHost: { document: b.scene.document, undo: () => b.scene.undo(), redo: () => b.scene.redo() },
      message: messages,
    });
    cleanups.push(() => target.dispose());
    setActiveEditTarget(target);
    const floor = b.scene.document.coalesceFloor;
    expect(floor).toBe(1);
    b.drag(2); await b.idle();
    expect(b.scene.document.coalesceFloor).toBe(floor);
    expect(b.scene.document.opCount).toBe(2);
    if (followingEdit) {
      // Different field on the SAME placement: rotation after a position drag.
      // Both are transformPlacement ops today, so primitive drag ops absorb this edit.
      const path = b.viewer.registry!.getPathForNode(b.nodes[0]);
      b.nodes[0].rotation.y = Math.PI / 2;
      b.viewer.emit('layout-transform-update', { path, position: [2, 0, 0], rotation: [0, 90, 0] });
      await b.idle();
      expect(b.scene.document.opCount).toBe(3);
      expect(await target.undo!()).toBe(true); await b.idle();
      expect(b.nodes[0].position.x).toBe(2);
      expect(b.nodes[0].rotation.y).toBeCloseTo(0);
    }
    expect(await target.undo!()).toBe(true); await b.idle();
    expect(b.nodes[0].position.x).toBe(1);
    expect(await target.undo!()).toBe(false);
    expect(messages.mock.calls.map(([, id]) => id)).toContain('variant-history-empty');
    expect(messages.mock.calls.map(([, id]) => id)).not.toContain('variant-history-reset');
    expect(variants.snapshot()).toEqual(values);
    expect(variants.canUndo).toBe(false);
    expect(await target.redo!()).toBe(true); await b.idle();
    target.dispose(); setActiveEditTarget(null);
    expect((await variants.activate(null)).ok).toBe(true);
    expect(b.scene.document.coalesceFloor).toBeNull();
    expect(b.scene.document.opCount).toBe(2);
    await b.scene.undo(); await b.idle();
    expect(b.nodes[0].position.x).toBe(1);
    await b.scene.undo(); await b.idle();
    expect(b.nodes[0].position.x).toBe(0);
  });

  it('without SceneStore drag retains direct store persistence', async () => {
    const b = await boot(); singleton.store = null;
    b.drag(3); await b.idle();
    expect(b.apply.count()).toBe(0);
    expect(b.h.store.getSnapshot().placed[0].position).toEqual([3, 0, 0]);
    // Festlegung 5 keeps the direct store write; Festlegung 7 (all _writeSingleTransform callers) drops the
    // listener re-entry's second autosave (unchanged main: 2; red first).
    expect(b.save).toHaveBeenCalledTimes(1);
  });

  it('drag during macro recording adds no macro lines; interruption/stop releases the floor and ordinary edits coalesce after undo', async () => {
    const b = await boot(); const recorder = new MacroRecorder();
    cleanups.push(() => recorder._resetForTest());
    const book = macroBookOf(b.scene.document);
    recorder.start(b.scene.document, book, 'gesture', { name: 'gesture' });
    const before = structuredClone(book.macros.get('gesture')?.steps ?? []);
    b.drag(2); await b.idle();
    expect(book.macros.get('gesture')?.steps ?? []).toEqual(before);
    expect(recorder.active).toBeNull(); // foreign gesture interrupts recording
    recorder.stop();
    expect(b.scene.document.coalesceFloor).toBeNull();
    await b.scene.undo(); await b.idle();
    b.external(3); await b.idle(); b.external(4); await b.idle();
    expect(b.scene.document.opCount).toBe(1);
  });
});

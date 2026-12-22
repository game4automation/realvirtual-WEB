// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** contract-node-identity R12; plan-2585 R3-3-Nachzug.
 * A late refused drop must never restore a display-frame pose into c.node.
 * Browser gesture rig follows robot-point-gizmo / robot-point-runtime-edit.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Matrix4 } from 'three';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverStore } from '../src/core/hmi/popover-store';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import type { RobotPointGizmo, RobotPointGizmoHooks } from '../src/core/engine/rv-robot-tools-types';

vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
const state = vi.hoisted(() => ({ store: null as {
  document: RvDocument; applyOp: RvDocument['applyOp']; withTransaction: RvDocument['withTransaction'];
  whenIdle: RvDocument['whenIdle']; isTransient(): boolean;
} | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach(off => off());
  state.store?.document.dispose(); state.store = null;
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  ikEditStore.clear(); popoverStore.hide(); clearAllProblems();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

type Probe = {
  beginDrag(e: PointerEvent, h: 'center'): void;
  _onPointerMove(e: PointerEvent): void;
  _onPointerUp(e: PointerEvent): void;
};
const pointer = (type: string, x: number) => new PointerEvent(type,
  { pointerId: 3, button: 0, clientX: x, clientY: 200, bubbles: true });

it.each([false, true].flatMap(coupled =>
  (['hide', 'dispose', 'selection'] as const).map(exit => [coupled, exit] as const)))(
  'R12: coupled=%s, %s before a late false commit preserves the exact author pose without an op',
  async (coupled, exit) => {
    const previousTools = robotTools.current;
    disposers.push(() => { robotTools.current = previousTools; });
    const r = robotEditorRig(2); disposers.push(r.dispose);
    vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
    const a = r.robots[0], node = a.target.node;
    // Same coupled display-port stand-in as ik-path-coupled-pick.test.ts:
    // W(t) * inverse(W0) differs from the author frame by [1, 2, 0].
    const port = robotTools.current!.coupled!;
    vi.spyOn(port, 'displayFrame').mockImplementation((path, out) => {
      if (!coupled || path !== a.path) return false;
      out.copy(new Matrix4().makeTranslation(1, 2, 0)); return true;
    });
    const doc = new RvDocument({ id: 'restore-r12', name: 'Restore R12', mode: 'scene',
      executor: new RvUnifiedExecutor(r.viewer, 'scene') });
    state.store = { document: doc, applyOp: vi.fn(doc.applyOp.bind(doc)),
      withTransaction: doc.withTransaction.bind(doc), whenIdle: doc.whenIdle.bind(doc),
      isTransient: () => false };
    const applyOp = vi.spyOn(doc, 'applyOp');
    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
    Object.assign(r.viewer.renderer, { domElement: canvas });
    a.path.startPath(); a.path.fixedUpdate(.01); a.drives.forEach(d => d.update(.01));
    r.scene.updateMatrixWorld(true);
    r.select(r.registry.getPathForNode(node)!);
    const editor = r.plugin as unknown as { gizmo: RobotPointGizmo; gizmoHooks: RobotPointGizmoHooks };
    const pg = editor.gizmo, g = pg.gizmo as unknown as Probe;
    let refuse!: (stored: boolean) => void;
    const deferred = new Promise<boolean>(resolve => { refuse = resolve; });
    // Pause at the commit boundary; no successful writer is involved in this refusal.
    const commit = vi.spyOn(editor.gizmoHooks, 'commit').mockReturnValue(deferred);
    const cancelled = vi.spyOn(editor.gizmoHooks, 'cancelled');
    const pos = node.position.toArray(), quat = node.quaternion.toArray();
    expect(pos).toEqual([0.2, 0.3, 0.4]);
    pg.update();
    const draggedNode = pg.gizmo.attachedNodes[0];
    const dragStart = draggedNode.position.toArray();
    g.beginDrag(pointer('pointerdown', 200), 'center');
    g._onPointerMove(pointer('pointermove', 260)); pg.update();
    expect(pg.isDragging).toBe(true);
    expect(draggedNode.position.toArray()).not.toEqual(dragStart);
    g._onPointerUp(pointer('pointerup', 260));
    expect(commit).toHaveBeenCalledTimes(1); expect(pg.pending).toBe(true);
    const candidate = commit.mock.calls[0][0];
    expect(candidate.node).toBe(node);
    if (exit === 'hide') r.select();
    else if (exit === 'dispose') pg.dispose();
    else r.select(r.registry.getPathForNode(r.robots[1].target.node)!);
    const other = r.robots[1].target.node;
    const otherPos = other.position.toArray(), otherQuat = other.quaternion.toArray();
    expect(doc.opCount).toBe(0);
    refuse(false);
    await deferred;
    // Drain the adapter's then/finally handlers, including the preview refresh.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(pg.pending).toBe(false);
    expect(cancelled).toHaveBeenCalledWith(candidate);
    expect(node.position.toArray()).toEqual(pos);
    expect(node.quaternion.toArray()).toEqual(quat);
    expect(other.position.toArray()).toEqual(otherPos);
    expect(other.quaternion.toArray()).toEqual(otherQuat);
    expect(state.store.applyOp).not.toHaveBeenCalled();
    expect(applyOp).not.toHaveBeenCalled(); expect(doc.opCount).toBe(0);
  });

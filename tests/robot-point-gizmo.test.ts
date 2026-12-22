// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 Phase 3 (9.6, R4, S4) — the point editor's adapter on the shared
 * TransformGizmo: one commit per gesture, Escape/cancel back to the start pose
 * without a commit, at most one live solve per frame, red handles while
 * unreachable, and the commit generation: no second gesture while a commit is
 * pending, a late refusal restores exactly the snapshot of its own gesture, an
 * abort makes the pending write skip and restores the pose.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
import { Mesh, MeshBasicMaterial, Object3D, PerspectiveCamera, Scene, Vector3 } from 'three';
import { robotGizmoRotation, setRobotGizmoRotation } from '../src/core/engine/rv-robot-gizmo-session';
import { robotQuickDescriptors } from '../src/core/hmi/robot-command-descriptors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { createRobotPointGizmo } from '../src/core/engine/rv-robot-point-gizmo';
import type { RobotPointGizmoHooks } from '../src/core/engine/rv-robot-tools-types';
import type { IKTargetEditCandidate as IKEditCandidate } from '../src/core/engine/rv-external-axis-types';
import type { TransformGizmoHost } from '../src/core/engine/rv-transform-gizmo';

const disposers: Array<() => void> = [];
beforeEach(() => setRobotGizmoRotation(false));
afterEach(() => { for (const d of disposers.splice(0)) d(); setRobotGizmoRotation(false); });

type Probe = { beginDrag(e: PointerEvent, h: 'center'): void; _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
const ev = (type: string, x: number) => new PointerEvent(type, { pointerId: 3, button: 0, clientX: x, clientY: 200, bubbles: true });

function setup(over: Partial<RobotPointGizmoHooks> = {}) {
  const scene = new Scene();
  const camera = new PerspectiveCamera(50, 1, 0.01, 100); camera.position.set(0, 0, 10); camera.updateMatrixWorld(true);
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
  const host = { camera, renderer: { domElement: canvas }, scene, controls: { enabled: true } } as unknown as TransformGizmoHost;
  const node = new Object3D(); node.name = 'P'; new Scene().add(node); node.updateMatrixWorld(true);
  const c = { node, robot: {} } as unknown as IKEditCandidate;
  let reachable = true;
  const hooks: RobotPointGizmoHooks = {
    mayEdit: vi.fn(() => true), live: vi.fn(() => reachable),
    commit: vi.fn(async () => true), cancelled: vi.fn(), ...over,
  };
  const pg = createRobotPointGizmo(host, hooks)!; disposers.push(() => pg.dispose());
  pg.show(c); pg.update();
  const g = pg.gizmo as unknown as Probe;
  const drag = (x: number, moves = [x]) => { g.beginDrag(ev('pointerdown', 200), 'center'); for (const m of moves) g._onPointerMove(ev('pointermove', m)); };
  const release = (x: number) => g._onPointerUp(ev('pointerup', x));
  return { pg, g, c, node, hooks, drag, release, scene, host, setReachable: (v: boolean) => { reachable = v; } };
}
const settle = () => new Promise(r => setTimeout(r, 0));

describe('robot point gizmo adapter', () => {
  it('one gesture = one commit with the drag-start pose as prev', async () => {
    const w = setup();
    w.drag(260, [230, 260]); w.release(260); await settle();
    expect(w.hooks.commit).toHaveBeenCalledTimes(1);
    const [, prevPos, prevQuat] = (w.hooks.commit as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(prevPos).toEqual([0, 0, 0]); expect(prevQuat).toEqual([0, 0, 0, 1]);
    expect(w.node.position.x).toBeGreaterThan(0.01);
  });

  it('at most one live solve per frame; the rest is solved by the next update()', () => {
    const w = setup();
    w.drag(210, [220, 230, 240]);
    expect(w.pg.liveSolves).toBe(1);
    w.pg.update(); expect(w.pg.liveSolves).toBe(2);
    w.pg.update(); expect(w.pg.liveSolves).toBe(2); // nothing new to solve
    w.release(240);
  });

  it('unreachable tints the handles red, release clears the tint', () => {
    const w = setup(); w.setReachable(false);
    const red = () => { let n = 0; w.scene.traverse(o => { const m = (o as Mesh).material as MeshBasicMaterial | undefined;
      if ((o as Mesh).isMesh && m && m.opacity !== 0 && m.color.getHex() === 0xff1744) n++; }); return n; };
    w.drag(240); expect(red()).toBeGreaterThan(3);
    w.release(240); expect(red()).toBe(0);
  });

  it('Escape cancels: start pose back, no commit, preview refreshed', () => {
    const w = setup();
    w.drag(260); expect(w.node.position.x).toBeGreaterThan(0.01);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(w.pg.isDragging).toBe(false); expect(w.node.position.length()).toBeLessThan(1e-12);
    expect(w.hooks.commit).not.toHaveBeenCalled(); expect(w.hooks.cancelled).toHaveBeenCalledWith(w.c);
  });

  it('a session that may no longer edit cancels the running drag', () => {
    let may = true; const w = setup({ mayEdit: () => may });
    w.drag(230); may = false; w.g._onPointerMove(ev('pointermove', 260));
    expect(w.pg.isDragging).toBe(false); expect(w.node.position.length()).toBeLessThan(1e-12);
  });

  it('S4: no second gesture while the commit is pending; a late refusal restores ITS snapshot', async () => {
    let reject!: (e: Error) => void;
    const w = setup({ commit: vi.fn(() => new Promise<boolean>((_, rj) => { reject = rj; })) });
    w.drag(260); w.release(260);
    const moved = w.node.position.x;
    expect(w.pg.pending).toBe(true);
    // A second press on the handle is vetoed while pending.
    window.dispatchEvent(ev('pointerdown', 200));
    expect(w.pg.isDragging).toBe(false);
    expect(w.node.position.x).toBe(moved);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reject(new Error('Limits.')); await settle(); await settle();
    expect(w.node.position.length()).toBeLessThan(1e-12);
    expect(w.pg.pending).toBe(false); expect(w.hooks.cancelled).toHaveBeenCalled();
  });

  it('S4: an abort during the pending commit makes its write skip (current() false) and restores the pose', async () => {
    let resolveCommit!: () => void; let current!: () => boolean;
    const w = setup({ commit: vi.fn((_c, _p, _q, cur) => { current = cur; return new Promise<boolean>(r => { resolveCommit = () => r(cur()); }); }) });
    w.drag(260); w.release(260);
    expect(current()).toBe(true);
    w.pg.abort('deactivated');
    expect(current()).toBe(false);
    resolveCommit(); await settle(); await settle();
    expect(w.node.position.length()).toBeLessThan(1e-12);
  });

  it('S4: a stored commit keeps the moved pose; the next gesture gets a new generation', async () => {
    const currents: Array<() => boolean> = [];
    const w = setup({ commit: vi.fn(async (_c, _p, _q, cur) => { currents.push(cur); return true; }) });
    w.drag(260); w.release(260); await settle();
    const moved = w.node.position.x;
    expect(moved).toBeGreaterThan(0.01);
    w.pg.update(); w.drag(300); w.release(300); await settle();
    expect(currents).toHaveLength(2); expect(currents[0]()).toBe(false); expect(currents[1]()).toBe(true);
  });

  it('pointercancel and hide during a drag cancel without a commit', () => {
    const a = setup(); a.drag(260); window.dispatchEvent(ev('pointercancel', 260));
    expect(a.node.position.length()).toBeLessThan(1e-12); expect(a.hooks.commit).not.toHaveBeenCalled();
    const b = setup(); b.drag(260); b.pg.hide();
    expect(b.node.position.length()).toBeLessThan(1e-12); expect(b.hooks.commit).not.toHaveBeenCalled(); expect(b.pg.visible).toBe(false);
  });
});

it('creates no point gizmo until its gate is released', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  expect(createRobotPointGizmo(undefined as never, undefined as never)).toBeNull();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']);
  expect(setup().pg).not.toBeNull();
});

describe('robot rotation handles are session UI', () => {
  it('starts with translation only; command reveals rings and their existing UI pickers', async () => {
    const w = setup(), root = w.scene.getObjectByName('__rvTransformGizmo')!;
    const rings = root.children.filter(child => child.userData.gizmoRotation);
    expect(robotGizmoRotation()).toBe(false); expect(w.pg.gizmo.rotationEnabled).toBe(false);
    expect(rings).toHaveLength(3); expect(rings.every(child => !child.visible)).toBe(true);
    expect(root.children.filter(child => !child.userData.gizmoRotation).every(child => child.visible)).toBe(true);
    // Quarter of the screen-facing ring, clear of the translation axes and centre.
    const radius = 0.46 * root.scale.x * Math.SQRT1_2;
    const screen = new Vector3(radius, radius, 0).project(w.host.camera);
    const ringPointer = new PointerEvent('pointermove', { clientX: (screen.x + 1) * 200, clientY: (1 - screen.y) * 200 });
    expect(w.pg.gizmo.handleAt(ringPointer)).toBeNull();
    // The camera looks down -Z, so the z arrow lies over the centre pixel; any translation handle proves picking still works.
    expect(w.pg.gizmo.handleAt(ev('pointermove', 200))).toMatch(/^(center|x|y|z)$/);
    const registry = new CommandRegistry();
    const descriptor = robotQuickDescriptors().find(d => d.id === 'ik.robot.toggleRotation')!;
    registry.register(descriptor);
    const viewer = { selectionManager: { getSnapshot: () => ({ nodes: [], selectedPaths: [] }) } } as unknown as RVViewer;
    expect(descriptor).toMatchObject({ scope: 'none', macro: false, readOnly: false });
    expect(descriptor.undoLabel).toBeUndefined();
    expect(await registry.execute(descriptor.id, {}, { viewer, origin: 'mcp' })).toMatchObject({ ok: true, value: { rotate: true } });
    expect(rings.every(child => child.visible)).toBe(true);
    expect(w.pg.gizmo.handleAt(ringPointer)).toMatch(/^r[xyz]$/);
    w.pg.hide(); w.pg.show(w.c); // session setting survives closing and reopening the point.
    expect(w.pg.gizmo.rotationEnabled).toBe(true);
    const next = setup(); expect(next.pg.gizmo.rotationEnabled).toBe(true);
    expect(await registry.execute(descriptor.id, { on: false }, { viewer, origin: 'ui' })).toMatchObject({ ok: true });
    expect(rings.every(child => !child.visible)).toBe(true);
    expect(w.pg.gizmo.handleAt(ringPointer)).toBeNull();
    expect(next.pg.gizmo.rotationEnabled).toBe(false);
    expect(w.hooks.commit).not.toHaveBeenCalled();
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { MuHandGizmo } from '../src/core/engine/rv-hand-move-mu-gizmo';
import { MovableGizmo } from '../src/core/engine/rv-hand-move-gizmo';
import type { HandMoveHost } from '../src/core/engine/rv-hand-move-gesture';
import { isUserParked } from '../src/core/engine/rv-mu-hold';
import { canvasPointerTools } from '../src/core/engine/rv-canvas-pointer-tools';
import { ConnectionHoldController, __setConnectionHoldsForTests } from '../src/core/engine/rv-connection-hold';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMuCommandsRegistered } from '../src/plugins/mu-interaction-plugin';
import type { RVViewer } from '../src/core/rv-viewer';
import { movableFixture } from './helpers/movable-hand-fixture';

const cleanup: Array<() => void> = [];
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']); __setConnectionHoldsForTests(new ConnectionHoldController()); });
afterEach(() => { cleanup.splice(0).reverse().forEach(off => off()); vi.unstubAllGlobals(); __setConnectionHoldsForTests(null); });
function fixture(group = false) {
  const scene = new Scene(), tm = new RVTransportManager(); tm.scene = scene;
  const parent = new Object3D(); parent.position.set(1, 0.2, -1); parent.rotation.y = 0.5; scene.add(parent);
  const nodes = [new Object3D(), ...(group ? [new Object3D()] : [])]; nodes.forEach((node, i) => { node.position.x = i * 0.3; parent.add(node); });
  const mus = nodes.map(node => new RVMovingUnit(node, 'source', new Vector3(0.05, 0.05, 0.05))); tm.mus.push(...mus);
  const canvas = document.createElement('canvas'); document.body.append(canvas);
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 800, 600) });
  const camera = new PerspectiveCamera(50, 4 / 3, 0.01, 100), origin = nodes[0].getWorldPosition(new Vector3());
  camera.position.copy(origin).add(new Vector3(2, 3, 5)); camera.lookAt(origin); camera.updateMatrixWorld(true);
  const controls = { enabled: true }, listeners = new Map<string, Set<() => void>>(), pick = vi.fn(() => { throw new Error('Unexpected scene pick'); });
  const viewer = { transportManager: tm, runtime: { state: 'paused' }, modes: { activeMode: 'hmi' }, simulationKernel: { mode: 'continuous' }, collisionManager: { invalidate: vi.fn() } };
  const host = { ...viewer, currentModelRoot: scene, registry: null, canvas, camera, blocked: false, hoveredNode: null, pick,
    gizmoHost: { scene, camera, renderer: { domElement: canvas }, controls, markRenderDirty() {}, markShadowsDirty() {} },
    markDirty() {}, controlsEnabled: () => controls.enabled, setControlsEnabled: (value: boolean) => { controls.enabled = value; }, cursorFallback: () => '',
    whenSceneReady: async () => {}, on: (name: string, fn: () => void) => {
      const set = listeners.get(name) ?? new Set<() => void>(); set.add(fn); listeners.set(name, set); return () => { set.delete(fn); };
    },
  } as unknown as HandMoveHost;
  const refused = vi.fn(), session = new MuHandGizmo(viewer, host, nodes, refused); session.update();
  const gizmoRoot = scene.getObjectByName('__rvTransformGizmo')!;
  const point = (local: Vector3) => local.clone().multiplyScalar(gizmoRoot.scale.x).add(gizmoRoot.position);
  const screen = (world: Vector3) => { const p = world.clone().project(camera); return { clientX: (p.x + 1) * 400, clientY: (1 - p.y) * 300 }; };
  const pointer = (type: string, at: { clientX: number; clientY: number }, shiftKey = false) => canvas.dispatchEvent(new PointerEvent(type, { ...at, shiftKey, pointerId: 51, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true }));
  cleanup.push(() => { session.dispose(); canvas.remove(); });
  return { scene, tm, nodes, mus, viewer, host, controls, session, refused, pick, canvas, gizmoRoot, point, screen, pointer, origin, listeners };
}

describe('MU runtime gizmo on the shared Phase B proxy', () => {
  it.each([false, true])('world-X pointer translation equals mu.move free placement (group=%s)', async group => {
    const f = fixture(group), epoch = modelEditEpoch(), starts = f.nodes.map(node => ({ parent: node.parent!, position: node.position.clone(), quaternion: node.quaternion.clone() }));
    const press = f.screen(f.point(new Vector3(0.6, 0, 0))), end = f.screen(f.point(new Vector3(0.6, 0, 0)).add(new Vector3(0.123, 0, 0)));
    expect(f.session.gizmo.handleAt(new PointerEvent('pointerdown', press))).toBe('x');
    f.pointer('pointerdown', press); f.pointer('pointermove', end); f.pointer('pointerup', end);
    const actual = f.nodes.map(node => node.getWorldPosition(new Vector3()));
    expect(actual[0].x).toBeCloseTo(f.origin.x + 0.123, 7); expect(actual[0].y).toBeCloseTo(f.origin.y, 7);
    expect(f.mus.every(isUserParked)).toBe(true); expect(f.controls.enabled).toBe(true); expect(modelEditEpoch()).toBe(epoch); expect(f.pick).not.toHaveBeenCalled();
    for (let i = 0; i < f.nodes.length; i++) {
      starts[i].parent.add(f.nodes[i]); f.nodes[i].position.copy(starts[i].position); f.nodes[i].quaternion.copy(starts[i].quaternion); f.mus[i].heldBy = null;
    }
    const commands = new CommandRegistry(); ensureMuCommandsRegistered(commands);
    const result = await commands.execute('mu.move', { ids: f.mus.map(mu => mu.id), x: actual[0].x, y: actual[0].y, z: actual[0].z, free: true }, { viewer: f.viewer as unknown as RVViewer, origin: 'mcp' });
    expect(result.ok).toBe(true); f.nodes.forEach((node, i) => expect(node.getWorldPosition(new Vector3()).distanceTo(actual[i])).toBeLessThan(1e-7));
  });
  it('offers XYZ, centre and Y ring only, with no added scene picks or configured grid', () => {
    const f = fixture();
    expect(f.gizmoRoot.children.filter(node => node.visible).map(node => node.userData.gizmoHandleGroup ?? node.userData.gizmoHandle)).toEqual(['x', 'y', 'z', 'ry', 'center']);
    expect(f.session.gizmo.snap).toEqual({ translateMm: 0, rotateDeg: 0 }); expect(f.session.proxy.quaternion.equals(new Quaternion())).toBe(true);
    expect(f.pick).not.toHaveBeenCalled();
  });
  it('Y-ring rotates the rigid group around its first origin and matches yawDeltaDeg', async () => {
    const f = fixture(true), start = f.nodes[1].getWorldPosition(new Vector3()).sub(f.origin), startQ = f.nodes[0].getWorldQuaternion(new Quaternion());
    const starts = f.nodes.map(node => ({ position: node.getWorldPosition(new Vector3()), quaternion: node.getWorldQuaternion(new Quaternion()) }));
    let press: { clientX: number; clientY: number } | undefined;
    for (let i = 0; i < 128; i++) {
      const angle = i * Math.PI / 64, at = f.screen(f.point(new Vector3(0.46 * Math.cos(angle), 0, 0.46 * Math.sin(angle))));
      if (f.session.gizmo.handleAt(new PointerEvent('pointerdown', at)) === 'ry') { press = at; break; }
    }
    expect(press).toBeDefined();
    const center = f.screen(f.origin), a = Math.atan2(press!.clientY - center.clientY, press!.clientX - center.clientX), radius = Math.hypot(press!.clientX - center.clientX, press!.clientY - center.clientY);
    const end = { clientX: center.clientX + radius * Math.cos(a + Math.PI / 3), clientY: center.clientY + radius * Math.sin(a + Math.PI / 3) };
    f.pointer('pointerdown', press!); f.pointer('pointermove', end); f.pointer('pointerup', end);
    const q = f.nodes[0].getWorldQuaternion(new Quaternion()).multiply(startQ.invert());
    expect(q.angleTo(new Quaternion())).toBeCloseTo(Math.PI / 3, 7);
    const relative = f.nodes[1].getWorldPosition(new Vector3()).sub(f.origin);
    expect(relative.distanceTo(start.applyQuaternion(q))).toBeLessThan(1e-7);
    expect(f.mus.every(isUserParked)).toBe(true);
    const actual = f.nodes.map(node => ({ position: node.getWorldPosition(new Vector3()), quaternion: node.getWorldQuaternion(new Quaternion()) }));
    f.session.dispose();
    f.nodes.forEach((node, i) => { f.scene.add(node); node.position.copy(starts[i].position); node.quaternion.copy(starts[i].quaternion); node.updateMatrixWorld(true); f.mus[i].heldBy = null; });
    const commands = new CommandRegistry(); ensureMuCommandsRegistered(commands);
    const result = await commands.execute('mu.move', { ids: f.mus.map(mu => mu.id), x: f.origin.x, y: f.origin.y, z: f.origin.z, free: true,
      yawDeltaDeg: 2 * Math.atan2(q.y, q.w) * 180 / Math.PI }, { viewer: f.viewer as unknown as RVViewer, origin: 'mcp' });
    expect(result.ok).toBe(true);
    f.nodes.forEach((node, i) => {
      expect(node.getWorldPosition(new Vector3()).distanceTo(actual[i].position)).toBeLessThan(1e-7);
      expect(node.getWorldQuaternion(new Quaternion()).angleTo(actual[i].quaternion)).toBeLessThan(1e-7);
    });
  });
  it.each(['escape', 'model-cleared', 'simulation-reset', 'mode-changing'])('restores every member and releases handles on %s', reason => {
    const f = fixture(true), starts = f.nodes.map(node => node.getWorldPosition(new Vector3()));
    const press = f.screen(f.point(new Vector3(0.6, 0, 0))), end = f.screen(f.point(new Vector3(0.6, 0, 0)).add(new Vector3(0.2, 0, 0)));
    f.pointer('pointerdown', press); f.pointer('pointermove', end);
    if (reason === 'escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    else for (const fn of [...(f.listeners.get(reason) ?? [])]) fn();
    f.nodes.forEach((node, i) => expect(node.getWorldPosition(new Vector3()).distanceTo(starts[i])).toBeLessThan(1e-7));
    expect(f.mus.every(mu => mu.heldBy === null)).toBe(true); expect(f.controls.enabled).toBe(true);
    f.session.dispose(); expect(canvasPointerTools.get(f.canvas)?.size).toBe(0);
  });
  it('caches MU identities and uses membership rather than searching every frame', () => {
    const f = fixture(true);
    const find = vi.spyOn(f.tm.mus, 'find');
    const membership = vi.spyOn(f.tm, 'hasMU');
    expect(f.session.update()).toBe(true); expect(f.session.update()).toBe(true);
    expect(find).not.toHaveBeenCalled(); expect(membership).toHaveBeenCalledWith(f.mus[0]); expect(membership).toHaveBeenCalledWith(f.mus[1]);
    f.mus[1].markedForRemoval = true;
    expect(f.session.update()).toBe(false); expect(canvasPointerTools.get(f.canvas)?.size).toBe(0);
  });
  it('rechecks a cached carrier holder when a handle is pressed', () => {
    const f = fixture(); f.mus[0].heldBy = 'grip';
    const press = f.screen(f.point(new Vector3(0.6, 0, 0)));
    f.pointer('pointerdown', press);
    expect(f.refused).toHaveBeenCalledWith('This carrier is held by a gripper');
    expect(f.mus[0].heldBy).toBe('grip');
  });
  it('opening a Movable gizmo closes the MU gizmo on the same canvas', () => {
    const f = fixture(), movable = movableFixture(); f.scene.add(movable.root);
    cleanup.push(() => movable.dispose());
    const host = Object.assign({}, f.host, { registry: movable.registry, currentModelRoot: movable.root });
    const other = new MovableGizmo(movable.node, host); cleanup.push(() => other.dispose());
    expect(f.session.update()).toBe(false); expect(canvasPointerTools.get(f.canvas)?.size).toBe(1);
  });
});

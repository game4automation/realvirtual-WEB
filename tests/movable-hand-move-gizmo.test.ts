// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Euler, Object3D, PerspectiveCamera, Quaternion, Raycaster, Scene, Vector2, Vector3 } from 'three';
import { movableFixture } from './helpers/movable-hand-fixture';
import { MovableGizmo, MovableGizmoController } from '../src/core/engine/rv-hand-move-gizmo';
import { closestOnAxis, TransformGizmo } from '../src/core/engine/rv-transform-gizmo';
import type { HandMoveHost } from '../src/core/engine/rv-hand-move-gesture';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMovableCommandsRegistered } from '../src/core/hmi/movable-command-descriptors';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { canvasPointerTools } from '../src/core/engine/rv-canvas-pointer-tools';
import { rotationDegrees } from '../src/core/engine/rv-hand-move';

const cleanup: Array<() => void> = [];
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']));
afterEach(() => { cleanup.splice(0).reverse().forEach(off => off()); setRemoteOwnershipActive(false); vi.unstubAllGlobals(); });

function fixture(axes: 'X' | 'XZ' | 'XYZ' = 'XZ', rotation: 'none' | 'Y' | 'XYZ' = 'none', tiltDeg = 0) {
  const node = new Object3D(); node.rotation.x = tiltDeg * Math.PI / 180;
  const f = movableFixture(new Object3D(), node), scene = new Scene(); scene.add(f.root);
  f.root.rotation.set(.2, .6, -.1); f.root.position.set(.3, .2, -.4); scene.updateMatrixWorld(true);
  f.movable.Axes = axes; f.movable.Rotate = rotation;
  const camera = new PerspectiveCamera(50, 4 / 3, .01, 100), canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:600px'; document.body.append(canvas);
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 800, 600) });
  const position = f.node.getWorldPosition(new Vector3());
  camera.position.copy(position).add(new Vector3(2, 3, 5).applyQuaternion(f.root.quaternion));
  camera.up.copy(new Vector3(0, 1, 0).applyQuaternion(f.root.quaternion)); camera.lookAt(position); camera.updateMatrixWorld(true);
  const controls = { enabled: true }, markDirty = vi.fn(), pick = vi.fn(() => { throw new Error('A gizmo must not pick the scene'); });
  const gizmoHost = { scene, camera, renderer: { domElement: canvas }, controls, markRenderDirty: markDirty, markShadowsDirty: vi.fn() };
  const host = Object.assign(f.viewer, { camera, canvas, blocked: false, hoveredNode: null, gizmoHost, pick,
    controlsEnabled: () => controls.enabled, setControlsEnabled: (value: boolean) => { controls.enabled = value; }, cursorFallback: () => '', markDirty,
  }) as unknown as HandMoveHost;
  const controller = new MovableGizmoController(host); controller.activate(); controller.set(f.node, true); controller.frame();
  const session = (controller as unknown as { session: MovableGizmo }).session;
  const root = scene.getObjectByName('__rvTransformGizmo')!;
  const screen = (point: Vector3) => { const p = point.clone().project(camera); return { clientX: (p.x + 1) * 400, clientY: (1 - p.y) * 300 }; };
  const point = (local: Vector3) => local.clone().multiplyScalar(root.scale.x).applyQuaternion(root.quaternion).add(root.position);
  const pointer = (type: string, at: { clientX: number; clientY: number }, shiftKey = false) => {
    const event = new PointerEvent(type, { ...at, shiftKey, pointerId: 42, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, cancelable: true });
    canvas.dispatchEvent(event); return event;
  };
  const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
  cleanup.push(() => { controller.dispose(); f.dispose(); canvas.remove(); });
  return { ...f, scene, camera, canvas, controls, host, controller, session, gizmoRoot: root, commands, point, screen, pointer, pick };
}

function sweepRing(f: ReturnType<typeof fixture>, handle: 'rx' | 'ry' | 'rz', sweepDegrees: number, release = true) {
  let press: { clientX: number; clientY: number } | undefined;
  for (let i = 0; i < 128; i++) {
    const a = i / 64 * Math.PI, u = .46 * Math.cos(a), v = .46 * Math.sin(a);
    const at = f.screen(f.point(handle === 'rx' ? new Vector3(0, u, v) : handle === 'ry' ? new Vector3(u, 0, v) : new Vector3(u, v, 0)));
    if (f.session.gizmo.handleAt(new PointerEvent('pointerdown', at)) === handle) { press = at; break; }
  }
  expect(press).toBeDefined();
  const center = f.screen(f.root.position), angle = Math.atan2(press!.clientY - center.clientY, press!.clientX - center.clientX);
  const radius = Math.hypot(press!.clientX - center.clientX, press!.clientY - center.clientY), sweep = sweepDegrees * Math.PI / 180;
  const end = { clientX: center.clientX + radius * Math.cos(angle + sweep), clientY: center.clientY + radius * Math.sin(angle + sweep) };
  f.pointer('pointerdown', press!); f.pointer('pointermove', end);
  expect(f.session.gizmo.isDragging).toBe(true);
  if (release) f.pointer('pointerup', end);
  return end;
}

describe('Movable gizmo pointer path', () => {
  it('keeps all seven handles visible and pickable by default for existing gizmo callers', () => {
    const f = fixture(); f.controller.dispose();
    const g = new TransformGizmo(f.host.gizmoHost!); cleanup.push(() => g.dispose());
    g.attach([f.node]); g.update(); const root = f.scene.getObjectByName('__rvTransformGizmo')!;
    expect(root.children.filter(node => node.visible).map(node => node.userData.gizmoHandleGroup ?? node.userData.gizmoHandle)).toEqual(['x', 'y', 'z', 'rx', 'ry', 'rz', 'center']);
    g.setEnabledHandles(new Set(['x'])); expect(root.children.filter(node => node.visible)).toHaveLength(1);
    g.setEnabledHandles(null); expect(root.children.every(node => node.visible)).toBe(true);
  });
  it('hides disabled geometry and refuses a pointer grab on its invisible picker', () => {
    const f = fixture('X');
    expect(f.gizmoRoot.children.filter(node => node.visible).map(node => node.userData.gizmoHandleGroup ?? node.userData.gizmoHandle)).toEqual(['x']);
    const hidden = f.screen(f.point(new Vector3(0, .6, 0)));
    expect(f.session.gizmo.handleAt(new PointerEvent('pointerdown', hidden))).toBeNull();
    f.pointer('pointerdown', hidden); expect(f.session.gizmo.isDragging).toBe(false); expect(f.controls.enabled).toBe(true);
  });
  it('uses closestOnAxis for the parent X arrow and matches movable.move with parent snapping', async () => {
    const f = fixture('X'); f.movable.SnapMm = 10; f.controller.frame();
    const press = f.screen(f.point(new Vector3(.6, 0, 0)));
    expect(f.session.gizmo.handleAt(new PointerEvent('pointerdown', press))).toBe('x');
    const worldStart = f.root.position.clone(), axis = new Vector3(1, 0, 0).applyQuaternion(f.root.quaternion);
    const end = f.screen(f.point(new Vector3(.6, 0, 0)).addScaledVector(axis, .123));
    const ray = (at: typeof press) => { const r = new Raycaster(); r.setFromCamera(new Vector2(at.clientX / 400 - 1, 1 - at.clientY / 300), f.camera); return r.ray; };
    const a = ray(press), b = ray(end);
    const delta = closestOnAxis(worldStart, axis, b.origin, b.direction) - closestOnAxis(worldStart, axis, a.origin, a.direction);
    expect(delta).toBeCloseTo(.123, 8);
    const epoch = modelEditEpoch(); f.pointer('pointerdown', press); f.pointer('pointermove', end); f.pointer('pointerup', end);
    expect(f.node.position.toArray()).toEqual([.12, 0, 0]); expect(modelEditEpoch()).toBe(epoch); expect(f.pick).not.toHaveBeenCalled();
    const result = await f.commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [123, 0, 0] }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { positionMm: [120, 0, 0] } }); expect(f.controls.enabled).toBe(true);
  });
  it('constrains the XZ centre to the rotated parent plane and snaps millimetres there', () => {
    const f = fixture(); f.movable.SnapMm = 10; f.controller.frame();
    // Retain the off-centre grab-offset regression inside the radius-.08 sphere.
    const start = f.point(new Vector3(.03, 0, -.06)), end = start.clone().add(new Vector3(.123, 0, .237).applyQuaternion(f.root.quaternion));
    const press = f.screen(start), destination = f.screen(end);
    expect(f.session.gizmo.handleAt(new PointerEvent('pointerdown', press))).toBe('center');
    f.pointer('pointerdown', press); expect(f.session.gizmo.activeHandle).toBe('center');
    f.pointer('pointermove', destination); f.pointer('pointerup', destination);
    expect(f.node.position.x).toBeCloseTo(.12, 8); expect(f.node.position.z).toBeCloseTo(.24, 8); expect(f.node.position.y).toBe(0);
  });
  it.each(['z', 'x'] as const)('prefers the EXACT projected origin at 30-degree elevation on +%s for an XZ plane drag, with default picking unchanged', axis => {
    const f = fixture(), origin = f.node.getWorldPosition(new Vector3());
    const offset = axis === 'z' ? new Vector3(0, 3, 3 * Math.sqrt(3)) : new Vector3(3 * Math.sqrt(3), 3, 0);
    f.camera.position.copy(origin).add(offset.applyQuaternion(f.root.quaternion));
    f.camera.lookAt(origin); f.camera.updateMatrixWorld(true); f.controller.frame();
    const press = f.screen(origin);
    // Same proxy, camera and translation subset, with the new option omitted.
    const ordinary = new TransformGizmo(f.host.gizmoHost!);
    ordinary.setEnabledHandles(new Set(['x', 'z', 'center'])); ordinary.attach([f.session.proxy]); ordinary.update();
    expect(ordinary.handleAt(new PointerEvent('pointerdown', press))).toBe(axis);
    ordinary.dispose();
    const ringPreferred = new TransformGizmo(f.host.gizmoHost!, { preferCenter: true });
    const ring = axis === 'z' ? 'rx' : 'rz';
    ringPreferred.setEnabledHandles(new Set(['x', 'z', 'center', ring])); ringPreferred.attach([f.session.proxy]); ringPreferred.update();
    expect(ringPreferred.handleAt(new PointerEvent('pointerdown', press))).toBe(ring);
    ringPreferred.dispose();
    expect(f.session.gizmo.handleAt(new PointerEvent('pointerdown', press))).toBe('center');
    f.pointer('pointerdown', press); expect(f.session.gizmo.activeHandle).toBe('center');
    const destination = f.screen(origin.clone().add(new Vector3(.123, 0, .237).applyQuaternion(f.root.quaternion)));
    f.pointer('pointermove', destination); f.pointer('pointerup', destination);
    expect(f.node.position.x).toBeCloseTo(.123, 8); expect(f.node.position.z).toBeCloseTo(.237, 8); expect(f.node.position.y).toBe(0);
    expect(f.pick).not.toHaveBeenCalled();
  });
  it('uses a view plane for the XYZ centre', () => {
    const f = fixture('XYZ');
    expect(f.session.gizmo.centerPlaneNormal).toBeNull();
    const press = f.screen(f.point(new Vector3(.03, 0, -.06))), end = { clientX: press.clientX + 40, clientY: press.clientY - 25 };
    expect(f.session.gizmo.handleAt(new PointerEvent('pointerdown', press))).toBe('center');
    f.pointer('pointerdown', press); expect(f.session.gizmo.activeHandle).toBe('center');
    f.pointer('pointermove', end); f.pointer('pointerup', end);
    const worldDelta = f.node.position.clone().applyQuaternion(f.root.quaternion);
    expect(worldDelta.length()).toBeGreaterThan(.01);
    expect(Math.abs(worldDelta.dot(f.camera.getWorldDirection(new Vector3())))).toBeLessThan(1e-8);
  });
  it('a snapped Y ring equals the rotation command under a rotated parent and keeps handles in that frame', async () => {
    const f = fixture('XZ', 'Y'); f.movable.SnapDeg = 15; f.controller.frame();
    let press: { clientX: number; clientY: number } | undefined;
    for (let i = 0; i < 32; i++) {
      const at = f.screen(f.point(new Vector3(.46 * Math.cos(i / 16 * Math.PI), 0, .46 * Math.sin(i / 16 * Math.PI))));
      if (f.session.gizmo.handleAt(new PointerEvent('pointerdown', at)) === 'ry') { press = at; break; }
    }
    expect(press).toBeDefined(); const center = f.screen(f.root.position);
    const angle = Math.atan2(press!.clientY - center.clientY, press!.clientX - center.clientX), radius = Math.hypot(press!.clientX - center.clientX, press!.clientY - center.clientY);
    const end = { clientX: center.clientX + radius * Math.cos(angle + .48), clientY: center.clientY + radius * Math.sin(angle + .48) };
    f.pointer('pointerdown', press!); f.pointer('pointermove', end);
    expect(f.node.rotation.y * 180 / Math.PI).toBeCloseTo(-30, 6);
    expect(f.gizmoRoot.quaternion.angleTo(f.viewer.currentModelRoot!.quaternion)).toBeLessThan(1e-7);
    f.pointer('pointerup', end); const gesture = f.node.quaternion.clone();
    const result = await f.commands.execute('movable.move', { path: 'Cell/drag_crate', rotationDeg: [0, -28, 0] }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { rotationDeg: [0, -30, 0] } }); expect(f.node.quaternion.angleTo(gesture)).toBeLessThan(1e-7);
  });
  it.each([
    [120, 0, 0], [-150, 0, 0], [120, 30, 7], [-150, 30, 7],
  ])('a Y ring from yaw %s, authored X tilt %s and grid %s turns about parent Y and matches the command', async (yaw, tilt, snap) => {
    const f = fixture('XZ', 'Y', tilt), axis = new Vector3(0, 1, 0);
    const home = f.movable.homeQuaternion, start = new Quaternion().setFromAxisAngle(axis, yaw * Math.PI / 180).multiply(home);
    f.node.quaternion.copy(start); f.movable.SnapDeg = snap; f.controller.frame();
    const before = f.node.getWorldQuaternion(new Quaternion()), sweep = snap ? 4 : 12;
    const desiredYaw = yaw - sweep, positiveYaw = (desiredYaw + 360) % 360;
    const expectedYaw = snap ? Math.round(positiveYaw / snap) * snap : positiveYaw;
    sweepRing(f, 'ry', sweep);
    const expected = new Quaternion().setFromAxisAngle(axis, expectedYaw * Math.PI / 180).multiply(home);
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    const delta = f.node.getWorldQuaternion(new Quaternion()).multiply(before.invert());
    const worldAxis = new Vector3(delta.x, delta.y, delta.z).normalize();
    expect(Math.abs(worldAxis.dot(axis.clone().applyQuaternion(f.root.quaternion)))).toBeCloseTo(1, 7);
    const gesture = f.node.quaternion.clone();
    f.node.quaternion.copy(start); f.controller.frame();
    const desired = new Quaternion().setFromAxisAngle(axis, desiredYaw * Math.PI / 180).multiply(home);
    const e = new Euler().setFromQuaternion(desired, 'XYZ');
    const result = await f.commands.execute('movable.move', { path: 'Cell/drag_crate', rotationDeg: [e.x, e.y, e.z].map(v => v * 180 / Math.PI) }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { yawDeg: expectedYaw } });
    expect(f.node.quaternion.angleTo(gesture)).toBeLessThan(1e-7);
    expect(f.gizmoRoot.quaternion.angleTo(f.root.quaternion)).toBeLessThan(1e-7);
  });
  it.each([['rx', 120], ['ry', 120], ['rz', 120], ['rx', -150], ['ry', -150], ['rz', -150]] as const)('an XYZ %s ring from %s degrees snaps only its parent-axis drag angle', (handle, yaw) => {
    const f = fixture('XYZ', 'XYZ', 30), y = new Vector3(0, 1, 0);
    const start = new Quaternion().setFromAxisAngle(y, yaw * Math.PI / 180).multiply(f.movable.homeQuaternion);
    f.node.quaternion.copy(start); f.movable.SnapDeg = 7; f.controller.frame();
    sweepRing(f, handle, 11);
    const axis = handle === 'rx' ? new Vector3(1, 0, 0) : handle === 'ry' ? y : new Vector3(0, 0, 1);
    const expected = new Quaternion().setFromAxisAngle(axis, -14 * Math.PI / 180).multiply(start);
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    expect(f.gizmoRoot.quaternion.angleTo(f.root.quaternion)).toBeLessThan(1e-7);
  });
  it.each(['rx', 'ry', 'rz'] as const)('snaps an XYZ %s sweep below half a step to zero and exactly 1.5 steps to two', handle => {
    const f = fixture('XYZ', 'XYZ', 30), y = new Vector3(0, 1, 0);
    const start = new Quaternion().setFromAxisAngle(y, 120 * Math.PI / 180).multiply(f.movable.homeQuaternion);
    f.node.quaternion.copy(start); f.movable.SnapDeg = 60; f.controller.frame();
    sweepRing(f, handle, -29);
    expect(f.node.quaternion.angleTo(start)).toBeLessThan(1e-7);
    f.controller.frame();
    sweepRing(f, handle, -90);
    const axis = handle === 'rx' ? new Vector3(1, 0, 0) : handle === 'ry' ? y : new Vector3(0, 0, 1);
    const expected = new Quaternion().setFromAxisAngle(axis, 120 * Math.PI / 180).multiply(start);
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
  });
  it.each((['Y', 'XYZ'] as const).flatMap(rotation => [7, 50].map(snap => ({ rotation, snap }))))(
    'round-trips an actual $rotation ring through the command with SnapDeg $snap', async ({ rotation, snap }) => {
      const f = fixture('XYZ', rotation, 30); f.movable.SnapDeg = snap; f.controller.frame();
      sweepRing(f, rotation === 'Y' ? 'ry' : 'rx', -176);
      const pose = f.node.quaternion.clone();
      const result = await f.commands.execute('movable.move', { path: 'Cell/drag_crate', rotationDeg: rotationDegrees(pose) }, { viewer: f.asViewer(), origin: 'mcp' });
      expect(result).toMatchObject({ ok: true }); expect(f.node.quaternion.angleTo(pose)).toBeLessThan(1e-7);
      if (!result.ok) throw new Error(result.reason);
      const reported = result.value as { rotationDeg: number[]; frame: 'parent' | 'world'; yawDeg?: number };
      for (let i = 0; i < 3; i++) {
        const args = rotation === 'Y' ? { yawDeg: reported.yawDeg } : { rotationDeg: reported.rotationDeg, frame: reported.frame };
        expect(await f.commands.execute('movable.move', { path: 'Cell/drag_crate', ...args }, { viewer: f.asViewer(), origin: 'mcp' })).toMatchObject({ ok: true });
        expect(f.node.quaternion.angleTo(pose)).toBeLessThan(1e-7);
      }
    });
  it('reuses handle, snap and plane configuration until properties or the parent change, checking ownership once per frame', () => {
    const f = fixture('XZ', 'Y');
    const handles = vi.spyOn(f.session.gizmo, 'setEnabledHandles'), ownerReads = vi.spyOn(f.registry, 'getComponentTypes');
    const snap = f.session.gizmo.snap, plane = f.session.gizmo.centerPlaneNormal;
    for (let i = 0; i < 5; i++) f.controller.frame();
    expect(handles).not.toHaveBeenCalled(); expect(f.session.gizmo.snap).toBe(snap); expect(f.session.gizmo.centerPlaneNormal).toBe(plane);
    // Exactly the node and model-root ancestors, once per frame.
    expect(ownerReads).toHaveBeenCalledTimes(10);
    f.movable.SnapDeg = 7; f.controller.frame(); expect(handles).toHaveBeenCalledTimes(1);
    f.movable.SnapMm = 10; f.controller.frame(); expect(handles).toHaveBeenCalledTimes(2);
    f.movable.Axes = 'X'; f.controller.frame(); expect(handles).toHaveBeenCalledTimes(3); expect(f.session.gizmo.centerPlaneNormal).toBeNull();
    f.movable.Rotate = 'XYZ'; f.controller.frame(); expect(handles).toHaveBeenCalledTimes(4);
    expect(f.session.gizmo.snap).toEqual({ translateMm: 10, rotateDeg: 7 });
    const parent = new Object3D(); f.root.add(parent); parent.add(f.node); f.controller.frame(); expect(handles).toHaveBeenCalledTimes(5);
  });
  it.each((['remote', 'disable', 'mode', 'removal', 'reset', 'pointercancel', 'lostpointercapture', 'escape', 'dispose', 'gate'] as const)
    .flatMap(kind => (['x', 'ry', 'rx', 'rz'] as const).map(handle => ({ kind, handle }))))(
    'restores the full drag-start pose and releases controls on $kind after $handle', ({ kind, handle }) => {
      const f = fixture('X', handle === 'x' ? 'none' : handle === 'ry' ? 'Y' : 'XYZ', 30);
      if (handle === 'x') f.node.rotation.set(.2, .3, .4);
      else f.node.quaternion.copy(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 120 * Math.PI / 180).multiply(f.movable.homeQuaternion));
      f.node.scale.set(-1.25, .75, 1.5); f.node.updateMatrixWorld(true); f.controller.frame();
      const quaternion = f.node.quaternion.clone(), scale = f.node.scale.clone();
      let end: { clientX: number; clientY: number };
      if (handle === 'x') {
        const press = f.screen(f.point(new Vector3(.6, 0, 0))); end = { clientX: press.clientX + 40, clientY: press.clientY };
        f.pointer('pointerdown', press); f.pointer('pointermove', end); expect(f.node.position.length()).toBeGreaterThan(.01);
      } else {
        end = sweepRing(f, handle, 12, false);
        expect(f.node.quaternion.angleTo(quaternion)).toBeGreaterThan(.01);
      }
      if (kind === 'remote') setRemoteOwnershipActive(true);
      if (kind === 'disable') f.movable.Enabled = false;
      if (kind === 'mode') f.viewer.modes.activeMode = 'editor';
      if (kind === 'removal') f.root.remove(f.node);
      if (kind === 'reset') f.events.emit('simulation-reset', {});
      if (kind === 'pointercancel' || kind === 'lostpointercapture') f.pointer(kind, end);
      if (kind === 'escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      if (kind === 'dispose') f.controller.dispose();
      if (kind === 'gate') vi.stubGlobal('__RV_RELEASED_GATES__', []);
      f.controller.frame();
      expect(f.node.position.toArray()).toEqual([0, 0, 0]); expect(f.node.quaternion.equals(quaternion)).toBe(true); expect(f.controls.enabled).toBe(true);
      expect(f.node.quaternion.toArray()).toEqual(quaternion.toArray()); expect(f.node.scale.toArray()).toEqual(scale.toArray());
      expect(f.canvas.style.cursor).not.toBe('grabbing');
    });
  it('refuses gesture and command when the release gate is off', async () => {
    const f = fixture('X'); vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const press = f.screen(f.point(new Vector3(.6, 0, 0))); f.pointer('pointerdown', press);
    expect(f.session.gizmo.isDragging).toBe(false);
    expect(await f.commands.execute('movable.gizmo', { path: 'Cell/drag_crate', on: true }, { viewer: f.asViewer(), origin: 'mcp' })).toMatchObject({ ok: false, kind: 'unavailable' });
  });
  it('commands cancel a live gizmo before writing and clear releases its pointer registration', async () => {
    const f = fixture('X'), press = f.screen(f.point(new Vector3(.6, 0, 0))), end = { clientX: press.clientX + 40, clientY: press.clientY };
    f.pointer('pointerdown', press); f.pointer('pointermove', end);
    expect((await f.commands.execute('movable.reset', { path: 'Cell/drag_crate' }, { viewer: f.asViewer(), origin: 'ui' })).ok).toBe(true);
    expect(f.node.position.length()).toBe(0); expect(f.session.gizmo.isDragging).toBe(false); expect(f.controls.enabled).toBe(true);
    f.controller.clear(); expect(f.scene.getObjectByName('__rvTransformGizmo')).toBeUndefined(); expect(canvasPointerTools.get(f.canvas)?.size).toBe(0);
  });
  it('handle hover has no scene pick or registry scan and stays within its p95 budget', () => {
    const f = fixture(); const scan = vi.spyOn(f.registry, 'forEachNode'), press = f.screen(f.point(new Vector3(.6, 0, 0)));
    const event = new PointerEvent('pointermove', press), samples: number[] = [];
    for (let i = 0; i < 100; i++) f.session.gizmo.handleAt(event);
    for (let i = 0; i < 500; i++) { const start = performance.now(); f.session.gizmo.handleAt(event); samples.push(performance.now() - start); }
    samples.sort((a, b) => a - b); expect(samples[Math.floor(samples.length * .95)]).toBeLessThanOrEqual(1);
    expect(scan).not.toHaveBeenCalled(); expect(f.pick).not.toHaveBeenCalled();
  });
});

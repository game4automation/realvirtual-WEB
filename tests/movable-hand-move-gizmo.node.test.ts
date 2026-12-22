// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Euler, Object3D, Quaternion, Vector3 } from 'three';
import { movableFixture } from './helpers/movable-hand-fixture';
import { movableGizmoHandles } from '../src/core/engine/rv-hand-move-gizmo';
import { HandMoveError, MovableHandDrag, moveMovable, movableSupportsRotation, requireMovable, rotationDegrees } from '../src/core/engine/rv-hand-move';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMovableCommandsRegistered } from '../src/core/hmi/movable-command-descriptors';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { transformDragBackend } from '../src/core/engine/rv-movable-drag-backend';

const fixtures: ReturnType<typeof movableFixture>[] = [];
function fixture(tiltDeg = 0, homeYawDeg = 0) {
  const node = new Object3D(); node.rotation.x = tiltDeg * Math.PI / 180;
  node.quaternion.premultiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), homeYawDeg * Math.PI / 180));
  const f = movableFixture(new Object3D(), node); fixtures.push(f); return f;
}
const yAxis = new Vector3(0, 1, 0);
const yawQuaternion = (degrees: number) => new Quaternion().setFromAxisAngle(yAxis, degrees * Math.PI / 180);
const xyzDegrees = (q: Quaternion) => new Euler().setFromQuaternion(q, 'XYZ').toArray().slice(0, 3).map(v => Number(v) * 180 / Math.PI);
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']));
afterEach(() => { fixtures.splice(0).forEach(f => f.dispose()); setRemoteOwnershipActive(false); vi.unstubAllGlobals(); });

describe('Movable gizmo policy and the shared runtime pose command', () => {
  it.each([
    ['XZ', ['x', 'z', 'center']], ['XYZ', ['x', 'y', 'z', 'center']],
    ['X', ['x']], ['Y', ['y']], ['Z', ['z']],
  ] as const)('offers exactly the %s translation subset for every rotation mode', (Axes, expected) => {
    for (const Rotate of ['none', 'Y', 'XYZ'] as const) {
      const rings = Rotate === 'none' ? [] : Rotate === 'Y' ? ['ry'] : ['rx', 'ry', 'rz'];
      expect([...movableGizmoHandles({ Axes, Rotate }, true)]).toEqual([...expected, ...rings]);
      expect([...movableGizmoHandles({ Axes, Rotate }, false)]).toEqual([...expected]);
    }
  });
  it('never advertises rotation rings on a physics-backed Movable', () => {
    const f = fixture(); f.movable.Rotate = 'XYZ'; f.node.userData.realvirtual = { FreeBody: { Enabled: true } };
    expect(movableSupportsRotation(f.node, f.asViewer())).toBe(false);
    expect([...movableGizmoHandles(f.movable, movableSupportsRotation(f.node, f.asViewer()))]).toEqual(['x', 'z', 'center']);
  });
  it('snaps the full pose in a rotated parent and returns parent/world XYZ Euler degrees', async () => {
    const f = fixture(); f.root.rotation.y = Math.PI / 3; f.root.position.set(2, 0, 3); f.root.updateMatrixWorld(true);
    f.movable.Rotate = 'XYZ'; f.movable.SnapMm = 10; f.movable.SnapDeg = 15;
    const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const result = await commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [23, 0, 47], rotationDeg: [13, 28, 43] }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { positionMm: [20, 0, 50], rotationDeg: [15, 30, 45], frame: 'parent' } });
    const local = f.node.quaternion.clone();
    const worldRotation = rotationDegrees(f.root.quaternion.clone().multiply(local));
    const worldPosition = new Vector3(.02, 0, .05).applyMatrix4(f.root.matrixWorld).multiplyScalar(1000).toArray();
    const world = moveMovable(requireMovable(f.node, f.asViewer()), f.asViewer(), { positionMm: worldPosition, rotationDeg: worldRotation, frame: 'world' });
    expect(f.node.position.toArray()).toEqual([.02, 0, .05]); expect(f.node.quaternion.angleTo(local)).toBeLessThan(1e-7);
    world.rotationDeg.forEach((angle, i) => expect(angle).toBeCloseTo(worldRotation[i], 5));
  });
  it.each(['x', 'z'] as const)('refuses a locked %s rotation atomically with its named reason', async axis => {
    const f = fixture(); f.movable.Rotate = 'Y'; const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const rotationDeg = [0, 15, 0]; rotationDeg[axis === 'x' ? 0 : 2] = 20;
    const result = await commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [200, 0, 300], rotationDeg }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(result).toMatchObject({ ok: false, details: { code: 'movable-rotation-locked' } });
    expect(f.node.position.toArray()).toEqual([0, 0, 0]); expect(f.node.quaternion.toArray()).toEqual([0, 0, 0, 1]);
  });
  it('refuses rotation by default and allows a rotation-only command without snapping position', () => {
    const f = fixture(), target = requireMovable(f.node, f.asViewer());
    expect(() => moveMovable(target, f.asViewer(), { rotationDeg: [0, 1, 0] })).toThrow('rotation is locked');
    f.movable.Rotate = 'Y'; f.movable.SnapDeg = 15; f.movable.SnapMm = 10; f.node.position.set(.003, 0, .007); f.node.updateMatrixWorld(true);
    const result = moveMovable(target, f.asViewer(), { rotationDeg: [0, 28, 0] });
    expect(result).toEqual({ positionMm: [3, 0, 7], rotationDeg: [0, 30, 0], frame: 'parent', yawDeg: 30 });
  });
  it.each([120, -150])('accepts parent-Y commands at %s degrees, preserves their direction and roundtrips the result', async yaw => {
    const f = fixture(); f.movable.Rotate = 'Y';
    const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const execute = (rotationDeg: number[]) => commands.execute('movable.move', { path: 'Cell/drag_crate', rotationDeg }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(await execute([0, yaw, 0])).toMatchObject({ ok: true, value: { rotationDeg: [0, yaw, 0], yawDeg: (yaw + 360) % 360 } });
    const result = await execute([0, yaw + 10, 0]);
    expect(result).toMatchObject({ ok: true, value: { rotationDeg: [0, yaw + 10, 0], yawDeg: (yaw + 370) % 360 } });
    expect(f.node.quaternion.angleTo(yawQuaternion(yaw + 10))).toBeLessThan(1e-7);
    if (!result.ok) throw new Error(result.reason);
    const pose = result.value as { rotationDeg: number[]; frame: 'parent' | 'world' };
    await execute([0, yaw, 0]);
    expect((await commands.execute('movable.move', { path: 'Cell/drag_crate', rotationDeg: pose.rotationDeg, frame: pose.frame }, { viewer: f.asViewer(), origin: 'mcp' })).ok).toBe(true);
    expect(f.node.quaternion.angleTo(yawQuaternion(yaw + 10))).toBeLessThan(1e-7);
  });
  it.each([120, -150])('snaps the absolute Y twist from a %s-degree start with an authored X tilt', yaw => {
    const f = fixture(30); f.movable.Rotate = 'Y'; f.root.rotation.set(.2, .6, -.1); f.root.updateMatrixWorld(true);
    const target = requireMovable(f.node, f.asViewer()), home = f.movable.homeQuaternion;
    const start = yawQuaternion(yaw).multiply(home);
    moveMovable(target, f.asViewer(), { rotationDeg: xyzDegrees(start) });
    f.movable.SnapDeg = 7;
    const desiredYaw = yaw + 8, snappedYaw = Math.round(((desiredYaw + 360) % 360) / 7) * 7;
    const drag = new MovableHandDrag(target, f.asViewer());
    const gesture = drag.rotateParent(yawQuaternion(8)); drag.commit();
    const expected = yawQuaternion(snappedYaw).multiply(home);
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    expect(gesture.yawDeg).toBe(snappedYaw);
    const worldDelta = f.node.getWorldQuaternion(new Quaternion()).multiply(f.root.quaternion.clone().multiply(start).invert());
    const worldAxis = new Vector3(worldDelta.x, worldDelta.y, worldDelta.z).normalize();
    expect(Math.abs(worldAxis.dot(yAxis.clone().applyQuaternion(f.root.quaternion)))).toBeCloseTo(1, 7);
    f.movable.SnapDeg = 0; moveMovable(target, f.asViewer(), { rotationDeg: xyzDegrees(start) }); f.movable.SnapDeg = 7;
    const command = moveMovable(target, f.asViewer(), { rotationDeg: xyzDegrees(yawQuaternion(desiredYaw).multiply(home)) });
    expect(command).toEqual(gesture); expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    moveMovable(target, f.asViewer(), { rotationDeg: gesture.rotationDeg, frame: gesture.frame });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
  });
  it('returns absolute world XYZ Euler results while Y yaw and snapping stay relative to home in the parent frame', () => {
    const f = fixture(30); f.movable.Rotate = 'Y'; f.movable.SnapDeg = 15;
    f.root.rotation.set(.2, .6, -.1); f.root.updateMatrixWorld(true);
    const target = requireMovable(f.node, f.asViewer());
    const local = yawQuaternion(128).multiply(f.movable.homeQuaternion);
    const result = moveMovable(target, f.asViewer(), { rotationDeg: xyzDegrees(f.root.quaternion.clone().multiply(local)), frame: 'world' });
    expect(result.yawDeg).toBe(135);
    const expected = yawQuaternion(135).multiply(f.movable.homeQuaternion);
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    moveMovable(target, f.asViewer(), { rotationDeg: result.rotationDeg, frame: result.frame });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
  });
  it('uses authored home as yaw zero even when home itself has a 120-degree parent-Y twist', () => {
    const f = fixture(30, 120); f.movable.Rotate = 'Y'; f.movable.SnapDeg = 7;
    const home = f.movable.homeQuaternion;
    const result = moveMovable(requireMovable(f.node, f.asViewer()), f.asViewer(), { rotationDeg: xyzDegrees(yawQuaternion(8).multiply(home)) });
    expect(result.yawDeg).toBe(7);
    expect(f.node.quaternion.angleTo(yawQuaternion(7).multiply(home))).toBeLessThan(1e-7);
  });
  it('refuses a node-local Y turn on authored X tilt and names the locked parent rotation', () => {
    const f = fixture(30); f.movable.Rotate = 'Y';
    const localYTurn = f.node.quaternion.clone().multiply(yawQuaternion(20));
    expect(() => moveMovable(requireMovable(f.node, f.asViewer()), f.asViewer(), { rotationDeg: xyzDegrees(localYTurn) }))
      .toThrow('Movable Z rotation is locked');
    expect(() => moveMovable(requireMovable(f.node, f.asViewer()), f.asViewer(), { rotationDeg: [30, 20, 0] }))
      .toThrow('use yawDeg');
    expect(f.node.quaternion.angleTo(f.movable.homeQuaternion)).toBeLessThan(1e-7);
  });
  it.each([7, 50])('round-trips Y command and ring results on the %s-degree home-relative grid', async snap => {
    const f = fixture(30, 120); f.movable.Rotate = 'Y'; f.movable.SnapDeg = snap;
    f.root.rotation.set(.2, .6, -.1); f.root.updateMatrixWorld(true);
    const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    expect(commands.get('movable.move')?.argsSchema?.yawDeg).toBe('number');
    const execute = (args: { yawDeg?: number; rotationDeg?: number[]; frame?: 'parent' | 'world' }) =>
      commands.execute('movable.move', { path: 'Cell/drag_crate', ...args }, { viewer: f.asViewer(), origin: 'mcp' });
    const expectedYaw = snap === 7 ? 175 : 200;
    const expected = yawQuaternion(expectedYaw).multiply(f.movable.homeQuaternion);
    const target = requireMovable(f.node, f.asViewer());
    const drag = new MovableHandDrag(target, f.asViewer());
    const gesture = drag.rotateParent(yawQuaternion(176)); drag.commit();
    expect(gesture.yawDeg).toBe(expectedYaw); expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    // Replay both public representations, including Euler output beyond 180 degrees.
    expect(await execute({ rotationDeg: gesture.rotationDeg, frame: gesture.frame })).toMatchObject({ ok: true });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    expect(await execute({ yawDeg: gesture.yawDeg, frame: 'world' })).toMatchObject({ ok: true, value: { yawDeg: expectedYaw } });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    // yawDeg sets the same authored tilted pose as the ring, after leaving that pose.
    f.node.quaternion.copy(f.movable.homeQuaternion);
    const locked = await execute({ rotationDeg: [30, 20, 0] });
    expect(locked).toMatchObject({ ok: false, details: { code: 'movable-rotation-locked' } });
    if (locked.ok) throw new Error('Accepted a locked X rotation');
    expect(locked.reason).toContain('yawDeg');
    const command = await execute({ yawDeg: 176, frame: 'world' });
    expect(command).toMatchObject({ ok: true, value: { yawDeg: expectedYaw } });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    if (!command.ok) throw new Error(command.reason);
    const result = command.value as { yawDeg: number; rotationDeg: number[]; frame: 'parent' | 'world' };
    for (let i = 0; i < 3; i++) {
      expect(await execute({ yawDeg: result.yawDeg })).toMatchObject({ ok: true, value: { yawDeg: expectedYaw } });
      expect(await execute({ rotationDeg: result.rotationDeg, frame: result.frame })).toMatchObject({ ok: true });
      expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    }
  });
  it.each(([7, 50]).flatMap(snap => (['parent', 'world'] as const).map(frame => ({ snap, frame }))))(
    'preserves the XYZ input branch and round-trips command and gesture results with SnapDeg $snap in $frame', async ({ snap, frame }) => {
    const f = fixture(); f.movable.Rotate = 'XYZ'; f.movable.SnapDeg = snap;
    const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const execute = (rotationDeg: number[]) => commands.execute('movable.move', { path: 'Cell/drag_crate', rotationDeg, frame }, { viewer: f.asViewer(), origin: 'mcp' });
    const expectedDegrees = snap === 7 ? [98, 0, 98] : [100, 0, 100];
    const expected = new Quaternion().setFromEuler(new Euler(expectedDegrees[0] * Math.PI / 180, 0, expectedDegrees[2] * Math.PI / 180, 'XYZ'));
    const inputDrag = new MovableHandDrag(requireMovable(f.node, f.asViewer()), f.asViewer());
    const gestureCommand = inputDrag.apply({ rotationDeg: [98, 0, 98], frame }); inputDrag.commit();
    expect(gestureCommand.rotationDeg).toEqual(expectedDegrees);
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    f.node.quaternion.identity();
    const command = await execute([98, 0, 98]);
    expect(command).toEqual({ ok: true, value: gestureCommand });
    expect(command).toMatchObject({ ok: true, value: { rotationDeg: expectedDegrees } });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    if (!command.ok) throw new Error(command.reason);
    const result = command.value as { rotationDeg: number[] };
    f.node.quaternion.identity();
    expect(await execute(result.rotationDeg)).toMatchObject({ ok: true });
    expect(f.node.quaternion.angleTo(expected)).toBeLessThan(1e-7);
    const drag = new MovableHandDrag(requireMovable(f.node, f.asViewer()), f.asViewer());
    // XYZ ring deltas are snapped by TransformGizmo before entering the shared engine.
    const gesture = drag.rotateParent(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), snap * Math.PI / 180)); drag.commit();
    const ringPose = f.node.quaternion.clone();
    for (let i = 0; i < 3; i++) {
      expect(await execute(gesture.rotationDeg)).toMatchObject({ ok: true });
      expect(f.node.quaternion.angleTo(ringPose)).toBeLessThan(1e-7);
    }
  });
  it('wraps an overshooting Y snap cell to zero and keeps that result stable', () => {
    const f = fixture(30); f.movable.Rotate = 'Y'; f.movable.SnapDeg = 11;
    const target = requireMovable(f.node, f.asViewer());
    const result = moveMovable(target, f.asViewer(), { yawDeg: 359 });
    expect(result.yawDeg).toBe(0); expect(f.node.quaternion.angleTo(f.movable.homeQuaternion)).toBeLessThan(1e-7);
    expect(moveMovable(target, f.asViewer(), { yawDeg: result.yawDeg }).yawDeg).toBe(0);
  });
  it.each([
    [{ yawDeg: 20, rotationDeg: [0, 20, 0] }, 'movable-rotation-conflict'],
    [{ yawDeg: NaN }, 'movable-invalid-rotation'], [{ yawDeg: Infinity }, 'movable-invalid-rotation'],
  ] as const)('refuses invalid yaw arguments atomically: %s', async (args, code) => {
    const f = fixture(30); f.movable.Rotate = 'Y';
    const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    expect(await commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [200, 0, 300], ...args }, { viewer: f.asViewer(), origin: 'mcp' }))
      .toMatchObject({ ok: false, details: { code } });
    expect(f.node.position.toArray()).toEqual([0, 0, 0]); expect(f.node.quaternion.toArray()).toEqual(f.movable.homeQuaternion.toArray());
  });
  it.each(['none', 'XYZ'] as const)('refuses yawDeg in Rotate %s', Rotate => {
    const f = fixture(30); f.movable.Rotate = Rotate;
    expect(() => moveMovable(requireMovable(f.node, f.asViewer()), f.asViewer(), { yawDeg: 20 })).toThrow("yawDeg requires Rotate:'Y'");
  });
  it('accepts equivalent Euler branches when rotation is disabled but refuses a real parent turn', () => {
    const f = fixture(); f.node.quaternion.copy(yawQuaternion(120));
    const target = requireMovable(f.node, f.asViewer());
    expect(moveMovable(target, f.asViewer(), { rotationDeg: [180, 60, 180] }).rotationDeg).toEqual([0, 120, 0]);
    expect(() => moveMovable(target, f.asViewer(), { rotationDeg: [0, 130, 0] })).toThrow('XYZ rotation is locked');
  });
  // Rows are objects: it.each spreads an array row into separate arguments, which would pass a single number.
  it.each([{ rotationDeg: [NaN, 0, 0] }, { rotationDeg: [0, Infinity, 0] }, { rotationDeg: [1, 2] }])('refuses malformed rotation $rotationDeg', ({ rotationDeg }) => {
    const f = fixture(); f.movable.Rotate = 'XYZ';
    try { moveMovable(requireMovable(f.node, f.asViewer()), f.asViewer(), { rotationDeg }); throw new Error('accepted'); }
    catch (error) { expect(error).toBeInstanceOf(HandMoveError); expect((error as HandMoveError).refusal.code).toBe('movable-invalid-rotation'); }
  });
  it('uses exactly the same pose engine for a drag session and an MCP command, without document work', async () => {
    const f = fixture(); f.movable.Rotate = 'XYZ'; f.movable.SnapDeg = 5; f.movable.SnapMm = 10;
    f.node.userData.realvirtual = { Movable: { Rotate: 'XYZ', SnapDeg: 5, SnapMm: 10 } };
    const authored = JSON.stringify(f.node.userData.realvirtual), epoch = modelEditEpoch();
    const drag = new MovableHandDrag(requireMovable(f.node, f.asViewer()), f.asViewer());
    const args = { positionMm: [23, 0, 47], rotationDeg: [13, 28, 43] };
    const gesture = drag.apply(args), pose = f.node.quaternion.clone(); drag.commit();
    const commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const command = await commands.execute('movable.move', { path: 'Cell/drag_crate', ...args }, { viewer: f.asViewer(), origin: 'mcp' });
    expect(command).toEqual({ ok: true, value: gesture }); expect(f.node.quaternion.angleTo(pose)).toBeLessThan(1e-7);
    expect(JSON.stringify(f.node.userData.realvirtual)).toBe(authored); expect(modelEditEpoch()).toBe(epoch);
    expect(commands.get('movable.move')).toMatchObject({ macro: false, toolClass: 'sim', readOnly: false });
    expect(commands.get('movable.gizmo')).toMatchObject({ macro: false, toolClass: 'sim', readOnly: false });
  });
  it.each(['Y', 'XYZ'] as const)('captures and restores exact live local TRS for %s parent-axis rotation', rotation => {
    const f = fixture(30); f.movable.Rotate = rotation; f.movable.SnapDeg = 7;
    f.root.position.set(.3, .2, -.4); f.root.rotation.set(.2, .6, -.1);
    f.node.position.set(.003, -0, .007); f.node.quaternion.copy(yawQuaternion(120).multiply(f.movable.homeQuaternion));
    f.node.scale.set(-1.25, .75, 1.5); f.root.updateMatrixWorld(true);
    const position = f.node.position.toArray(), quaternion = f.node.quaternion.toArray(), scale = f.node.scale.toArray();
    // Cover both first materialization and an already writable node.
    for (let i = 0; i < 2; i++) {
      const drag = new MovableHandDrag(requireMovable(f.node, f.asViewer()), f.asViewer());
      expect(drag.start.position.toArray()).toEqual(position); expect(drag.start.quaternion.toArray()).toEqual(quaternion);
      expect(drag.start.scale!.toArray()).toEqual(scale);
      drag.rotateParent(yawQuaternion(12)); expect(f.node.quaternion.toArray()).not.toEqual(quaternion);
      drag.cancel();
      expect(f.node.position.toArray()).toEqual(position); expect(f.node.quaternion.toArray()).toEqual(quaternion);
      expect(f.node.scale.toArray()).toEqual(scale);
    }
  });
  it('materializes frozen local TRS from baked matrices and restores that snapshot by copying', () => {
    const f = fixture(30); f.root.position.set(.3, .2, -.4); f.root.rotation.set(.2, .6, -.1);
    f.node.position.set(.123, .045, .237); f.node.scale.set(-1.25, .75, 1.5); f.root.updateMatrixWorld(true);
    const position = f.node.position.clone(), quaternion = f.node.quaternion.clone(), scale = f.node.scale.clone();
    f.node.matrixAutoUpdate = false; f.node.matrixWorldAutoUpdate = false;
    f.node.position.set(9, 9, 9); f.node.quaternion.identity(); f.node.scale.setScalar(9);
    const backend = transformDragBackend(f.node), start = backend.capture();
    expect(start.position.distanceTo(position)).toBeLessThan(1e-12);
    expect(start.quaternion.angleTo(quaternion)).toBeLessThan(1e-7); expect(start.scale!.distanceTo(scale)).toBeLessThan(1e-12);
    backend.write({ position: new Vector3(.2, 0, .3), quaternion: yawQuaternion(120) }); backend.write(start);
    expect(f.node.position.toArray()).toEqual(start.position.toArray()); expect(f.node.quaternion.toArray()).toEqual(start.quaternion.toArray());
    expect(f.node.scale.toArray()).toEqual(start.scale!.toArray());
  });
  it.each(['remote', 'mode', 'removal', 'disable', 'owner'] as const)('restores drag-start rotation and position on %s before a write', kind => {
    const f = fixture(); f.movable.Rotate = 'XYZ';
    const drag = new MovableHandDrag(requireMovable(f.node, f.asViewer()), f.asViewer());
    drag.apply({ positionMm: [200, 0, 300], rotationDeg: [15, 30, 45] });
    if (kind === 'remote') setRemoteOwnershipActive(true);
    if (kind === 'mode') f.viewer.modes.activeMode = 'editor';
    if (kind === 'removal') f.root.remove(f.node);
    if (kind === 'disable') f.movable.Enabled = false;
    if (kind === 'owner') f.root.userData.realvirtual = { Drive: {} };
    expect(() => drag.apply({ rotationDeg: [30, 60, 90] })).toThrow(HandMoveError);
    expect(f.node.position.equals(drag.start.position)).toBe(true); expect(f.node.quaternion.equals(drag.start.quaternion)).toBe(true);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { moveTcp } from '../src/plugins/mcp-bridge/rv-mcp-robot-run';
import { axisOwner, claimAxes, claimedAxisCount, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';

vi.mock('../src/core/engine/rv-transform-gizmo', () => ({ TransformGizmo: class {
  space = 'local'; isDragging = false; attach() {} update() {} dispose() {}
} }));
let rig: ReturnType<typeof robotEditorRig> | undefined;
beforeAll(async () => { ensureSimCommandsRegistered(); await commandRegistry.preload(['drive.jog']); });
afterEach(() => {
  rig?.dispose(); rig = undefined; releaseAllAxes(); commandRegistry.attachViewer(undefined);
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
function setup() {
  rig = robotEditorRig(); const a = rig.robots[0];
  Object.assign(rig.viewer, { drives: a.drives, runtime: { isAttached: true } });
  return { ...a, viewer: rig.viewer, registry: rig.registry };
}

it('moveTcp releases its synchronous pose so the next drive.jog moves the actual axis', async () => {
  vi.useFakeTimers(); const f = setup();
  expect(moveTcp(f.robot, { deltaJson: '{"position":[0,0,0]}' })).toMatchObject({ applied: true });
  expect(claimedAxisCount()).toBe(0);
  expect(f.drives.every(d => axisOwner(d) === null && !d.positionOverwrite)).toBe(true);
  const drive = f.drives[0], before = drive.currentPosition;
  const pending = commandRegistry.execute('drive.jog', { name: f.registry.getPathForNode(drive.node) }, { viewer: f.viewer, origin: 'mcp' });
  drive.update(.02); drive.update(.02); await vi.advanceTimersByTimeAsync(10);
  expect(await pending).toMatchObject({ ok: true, value: { moving: true, positionBefore: before } });
  expect(drive.currentPosition).toBeGreaterThan(before);
});

it('a moveTcp refused by joint limits leaves no claim or overwrite behind', () => {
  const f = setup(), drive = f.drives[0];
  drive.UseLimits = true; drive.LowerLimit = 0; drive.UpperLimit = .1;
  const before = f.drives.map(d => d.currentPosition);
  expect(moveTcp(f.robot, { deltaJson: '{"position":[0,0,0]}' })).toMatchObject({ applied: false });
  expect(f.drives.map(d => d.currentPosition)).toEqual(before);
  expect(claimedAxisCount()).toBe(0); expect(f.drives.every(d => !d.positionOverwrite)).toBe(true);
});

it('a pose-write exception releases every temporary axis', () => {
  const f = setup(); vi.spyOn(f.drives[0], 'applyToNode').mockImplementationOnce(() => { throw new Error('write failed'); });
  expect(() => moveTcp(f.robot, { deltaJson: '{"position":[0,0,0]}' })).toThrow('write failed');
  expect(claimedAxisCount()).toBe(0); expect(f.drives.every(d => !d.positionOverwrite)).toBe(true);
});

it('moveTcp refuses another controller and preserves its ownership and pose', () => {
  const f = setup(), owner = { name: 'Point editor' }; claimAxes(f.drives, owner);
  const before = f.drives.map(d => d.currentPosition);
  expect(moveTcp(f.robot, { deltaJson: '{"position":[0,0,0]}' })).toMatchObject({ applied: false, error: expect.stringContaining('Point editor') });
  expect(f.drives.map(d => d.currentPosition)).toEqual(before);
  expect(f.drives.every(d => axisOwner(d) === owner && d.positionOverwrite)).toBe(true);
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { clearDocumentFacts } from '../src/core/hmi/robot-point-document-gate';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';

const COMMAND = 'ik.robot.setHomeJoints';
const cleanups: Array<() => void> = [];
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.homeJoints']));
afterEach(() => {
  cleanups.splice(0).reverse().forEach(dispose => dispose());
  clearDocumentFacts(); releaseAllAxes(); resetSlotAuthority(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
async function rig() {
  const r = await robotQuickDocumentRig(false);
  cleanups.push(r.dispose); clearDocumentFacts();
  return r;
}

describe('robot home document command', () => {
  it('refuses with the same reason when the development gate is off', async () => {
    const r = await rig(), args = { robotPath: r.robotPath };
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(r.commands.enabled(COMMAND, args, r.viewer)).toEqual({ reason: 'Robot home is in development' });
    expect(await r.commands.execute(COMMAND, args, { origin: 'mcp', viewer: r.viewer }))
      .toMatchObject({ ok: false, reason: 'Robot home is in development' });
    expect(r.doc.opCount).toBe(0);
  });

  it('resolves omitted joints to a snapshot of current positions in chain order', async () => {
    const r = await rig(), joints = [10, -20, 30, 40, 50, 60];
    expect(r.commands.get(COMMAND)).toMatchObject({ scope: 'none', macro: true, readOnly: false,
      toolClass: 'edit', undoLabel: 'Set robot home', argsSchema: { robotPath: 'string', joints: 'number[]' } });
    r.a.drives.forEach((drive, i) => { drive.currentPosition = joints[i]; });
    const prepared = await r.commands.prepare(COMMAND, r.commands.captureContext(r.viewer), { robotPath: r.robotPath }, r.viewer);
    expect(prepared).toMatchObject({ ok: true, resolved: true, args: { robotPath: r.registry.getAddressForNode(r.a.robot.node), joints } });
    r.a.drives.forEach(drive => { drive.currentPosition = 99; });
    expect(prepared).toMatchObject({ args: { joints } });
  });

  it.each([
    { joints: [1, 2], reason: /exactly 6 values/ },
    { joints: [0, 0, NaN, 0, 0, 0], reason: /finite number/ },
    { joints: [0, 0, Infinity, 0, 0, 0], reason: /finite number/ },
  ])('refuses invalid joints with the same enablement and execution reason: $joints', async ({ joints, reason }) => {
    const r = await rig(), args = { robotPath: r.robotPath, joints };
    const enabled = r.commands.enabled(COMMAND, args, r.viewer);
    expect(enabled).toEqual({ reason: expect.stringMatching(reason) });
    expect(await r.commands.execute(COMMAND, args, { origin: 'mcp', viewer: r.viewer }))
      .toMatchObject({ ok: false, reason: enabled !== true && enabled.reason });
    expect(r.doc.opCount).toBe(0);
  });

  it('captures the current pose through direct UI execution as one undo step', async () => {
    const r = await rig(), previous = [1, 2, 3, 4, 5, 6], joints = [6, 5, 4, 3, 2, 1];
    r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints = [...previous];
    r.a.drives.forEach((drive, i) => { drive.currentPosition = joints[i]; });
    expect(await r.commands.execute(COMMAND, { robotPath: r.robotPath }, { origin: 'ui', viewer: r.viewer }))
      .toMatchObject({ ok: true, value: { joints } });
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(joints);
    expect(r.doc.opCount).toBe(1);
    await r.doc.undo();
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(previous);
    expect(r.doc.canUndo()).toBe(false);
    await r.doc.redo();
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(joints);
  });

  it('clears the home with [] and restores its previous values with one undo', async () => {
    const r = await rig(), previous = [10, 20, 30, 40, 50, 60];
    r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints = [...previous];
    const prepared = await r.commands.prepare(COMMAND, r.commands.captureContext(r.viewer), { robotPath: r.robotPath, joints: [] }, r.viewer);
    expect(prepared).toMatchObject({ ok: true, args: { joints: [] } });
    expect(await r.commands.execute(COMMAND, { robotPath: r.robotPath, joints: [] }, { origin: 'mcp', viewer: r.viewer }))
      .toMatchObject({ ok: true });
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual([]);
    expect(r.doc.opCount).toBe(1);
    await r.doc.undo();
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(previous);
    expect(r.doc.canUndo()).toBe(false);
  });

  it('records concrete joint numbers and replays them after the live pose changes', async () => {
    const r = await rig(), recorder = new MacroRecorder(), book = macroBookOf(r.doc);
    const joints = [12, -24, 36, -48, 60, 72];
    r.a.drives.forEach((drive, i) => { drive.currentPosition = joints[i]; });
    recorder.start(r.doc, book, 'Home', { id: 'robot-doc', name: 'Robot home' });
    const outcome = await runCommandStep({ command: COMMAND, args: { robotPath: r.robotPath }, viewer: r.viewer,
      registry: r.commands, recorder, doc: r.doc });
    recorder.stop();
    expect(outcome.recorded).toBe(true); expect(outcome.result.ok).toBe(true);
    expect(book.macros.get('Home')!.steps).toEqual([expect.objectContaining({ kind: 'command', command: COMMAND,
      args: { robotPath: r.registry.getAddressForNode(r.a.robot.node), joints } })]);
    expect(r.doc.opCount).toBe(1);
    await r.doc.undo(); r.a.drives.forEach(drive => { drive.currentPosition = 99; });
    expect(await r.commands.execute(COMMAND, outcome.args, { origin: 'mcp', viewer: r.viewer })).toMatchObject({ ok: true });
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(joints);
  });

  it('refuses a robot without axes instead of silently clearing the home', async () => {
    const r = await rig(), robot = r.viewer.registry!.getByPath<RVRobotIK>('RobotIK', r.robotPath)!;
    vi.spyOn(robot, 'getAxisDrives').mockReturnValue([]);
    expect(r.commands.enabled(COMMAND, { robotPath: r.robotPath }, r.viewer)).toEqual({ reason: 'This robot has no axes' });
  });

  it('plan-2580: [] clears the home of a robot whose axes do not resolve (no axis check for the clear)', async () => {
    const r = await rig(), previous = [10, 20, 30, 40, 50, 60], args = { robotPath: r.robotPath, joints: [] };
    r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints = [...previous];
    const robot = r.viewer.registry!.getByPath<RVRobotIK>('RobotIK', r.robotPath)!;
    vi.spyOn(robot, 'getAxisDrives').mockReturnValue([]);
    expect(r.commands.enabled(COMMAND, args, r.viewer)).toBe(true);
    expect(await r.commands.execute(COMMAND, args, { origin: 'mcp', viewer: r.viewer })).toMatchObject({ ok: true, value: { joints: [] } });
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual([]);
    expect(r.doc.opCount).toBe(1);
    await r.doc.undo();
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(previous);
    // Any non-empty list still needs the axes.
    expect(r.commands.enabled(COMMAND, { robotPath: r.robotPath, joints: [1, 2, 3, 4, 5, 6] }, r.viewer))
      .toEqual({ reason: 'This robot has no axes' });
  });

  it.each([
    { name: 'release gate closed', reason: 'Robot home is in development', arrange: () => vi.stubGlobal('__RV_RELEASED_GATES__', []) },
    { name: 'invalid target', reason: expect.stringContaining('target-not-found'), robotPath: 'missing' },
    { name: 'read-only document', reason: 'The open project is read-only.', readOnly: true },
  ])('plan-2580 R2-4: the clear keeps every other gate ($name) — refused without mutation', async ({ reason, arrange, robotPath, readOnly }) => {
    const r = await rig(), previous = [10, 20, 30, 40, 50, 60];
    r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints = [...previous];
    vi.spyOn(r.viewer.registry!.getByPath<RVRobotIK>('RobotIK', r.robotPath)!, 'getAxisDrives').mockReturnValue([]);
    arrange?.();
    if (readOnly) r.backend.writable = false;
    const args = { robotPath: robotPath ?? r.robotPath, joints: [] };
    expect(r.commands.enabled(COMMAND, args, r.viewer)).toEqual({ reason });
    expect(await r.commands.execute(COMMAND, args, { origin: 'mcp', viewer: r.viewer })).toMatchObject({ ok: false, reason });
    expect(r.doc.opCount).toBe(0);
    expect(r.a.robot.node.userData.realvirtual.RobotIK.HomeJoints).toEqual(previous);
  });

  it('refuses missing robots and read-only documents without adding history', async () => {
    const r = await rig();
    expect(r.commands.enabled(COMMAND, { robotPath: 'missing' }, r.viewer))
      .toEqual({ reason: expect.stringContaining('target-not-found') });
    r.backend.writable = false;
    const args = { robotPath: r.robotPath, joints: [] };
    expect(r.commands.enabled(COMMAND, args, r.viewer)).toEqual({ reason: 'The open project is read-only.' });
    expect(await r.commands.execute(COMMAND, args, { origin: 'mcp', viewer: r.viewer }))
      .toMatchObject({ ok: false, reason: 'The open project is read-only.' });
    expect(r.doc.opCount).toBe(0);
  });
});

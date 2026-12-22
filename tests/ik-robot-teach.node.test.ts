// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import type { ExternalAxisLink, ExternalAxisHooks } from '../src/core/engine/rv-external-axis-types';
import { RVDrive } from '../src/core/engine/rv-drive';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { currentRobotToolWorld } from '../src/core/engine/rv-robot-tool-pose';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(f => f()); releaseAllAxes(); resetSlotAuthority(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function rig(withPath = false) { const r = await robotQuickDocumentRig(withPath); cleanups.push(r.dispose); return r; }

describe('teach is one command and one document transaction', () => {
  it('uses the same numbered program sequence as New path when Teach creates another program', async () => {
    const r = await rig();
    expect((await r.teach()).ok).toBe(true);
    const first = r.a.robot.getPaths()[0]; expect(first.node.name).toBe('Program1');
    const result = await r.commands.execute('ik.robot.teach', { robotPath: r.registry.getAddressForNode(r.a.robot.node), createPath: true }, { viewer: r.viewer, origin: 'mcp' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(r.a.robot.getPaths().map(p => p.node.name)).toEqual(['Program1', 'Program2']);
    expect(first.targets).toHaveLength(1); expect(r.a.robot.getPaths()[1].targets).toHaveLength(1);
    expect(r.doc.opCount).toBe(2);
  });
  it('creates Program1 and a current-pose point in one undo step and redoes the same identities', async () => {
    const r = await rig(); r.a.drives.forEach((d, i) => { d.currentPosition = i * 5; });
    r.a.drives.forEach(d => d.applyToNode());
    const expectedPose = currentRobotToolWorld(r.a.robot)!.toArray();
    const result = await r.teach(); expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const value = result.value as { pathPath: string; targetPath: string };
    const path = r.a.robot.getPaths()[0]; expect(path.node.name).toBe('Program1');
    expect(path.targets[0].AxisPos).toEqual([0, 5, 10, 15, 20, 25]);
    path.targets[0].node.matrixWorld.toArray().forEach((value, i) => expect(value).toBeCloseTo(expectedPose[i], 10));
    const address = r.registry.getAddressForNode(path.targets[0].node);
    expect(path.node.userData.realvirtual.IKPath.Path[0].address).toBe(address);
    expect(path.node.userData.realvirtual.IKPath.Path[0].path).toBeUndefined();
    expect(r.doc.opCount).toBe(1); expect(r.doc.ops[0]).toMatchObject({ kind: 'composite', ops: expect.any(Array) });
    await r.doc.undo(); expect(r.registry.getNode(value.pathPath)).toBeNull(); expect(r.registry.getNode(value.targetPath)).toBeNull();
    await r.doc.redo();
    const restored = r.a.robot.getPaths()[0]; expect(restored.targets).toHaveLength(1);
    expect(r.registry.getAddressForNode(restored.targets[0].node)).toBe(address); expect(r.doc.opCount).toBe(1);
  });
  it('rolls the program back if point creation fails', async () => {
    const r = await rig(); const create = r.viewer.createComponentNode.bind(r.viewer);
    vi.spyOn(r.viewer, 'createComponentNode').mockImplementation((spec, id) => {
      if (spec.components.IKTarget) throw new Error('Point creation refused');
      return create(spec, id);
    });
    const result = await r.teach(); expect(result).toMatchObject({ ok: false, kind: 'disabled',
      reason: 'The taught point could not be created', details: { code: 'robot-teach-point-create' } });
    expect(r.a.robot.getPaths()).toHaveLength(0); expect(r.doc.opCount).toBe(0);
    expect(r.registry.getAll('IKPath')).toHaveLength(0);
    expect(r.registry.getAll('IKTarget')).toHaveLength(1); // Only the pre-existing, unreferenced fixture point.
  });
  it('records exactly one fully resolved macro line with a frozen pose', async () => {
    const r = await rig(), recorder = new MacroRecorder(), book = macroBookOf(r.doc);
    recorder.start(r.doc, book, 'Teach', { id: 'robot-doc', name: 'Robot program' });
    const outcome = await runCommandStep({ command: 'ik.robot.teach', args: { robotPath: r.robotPath }, viewer: r.viewer,
      registry: r.commands, recorder, doc: r.doc });
    expect(outcome.recorded).toBe(true); expect(outcome.result.ok).toBe(true); recorder.stop();
    const macro = book.macros.get('Teach')!; expect(macro.steps).toHaveLength(1);
    expect(macro.steps[0]).toMatchObject({ kind: 'command', command: 'ik.robot.teach', args: {
      robotPath: r.registry.getAddressForNode(r.a.robot.node), parentPath: r.registry.getAddressForNode(r.a.robot.node), createPath: true, pathName: 'Program1', pointName: 'Point1', pose: { axisPos: [0, 0, 0, 0, 0, 0] } } });
    expect(r.doc.opCount).toBe(1);
    await r.doc.undo(); r.a.drives.forEach(d => { d.currentPosition = 30; });
    const replay = await r.commands.execute('ik.robot.teach', outcome.args, { viewer: r.viewer, origin: 'mcp' });
    expect(replay.ok).toBe(true); expect(r.a.robot.getPaths()[0].targets[0].AxisPos).toEqual([0, 0, 0, 0, 0, 0]);
    await r.doc.undo();
    expect(r.registry.getPathForNode(r.scene)).toBe('');
    const legacy = { ...(outcome.args as object), parentPath: '' };
    expect(r.commands.enabled('ik.robot.teach', legacy, r.viewer)).toBe(true);
    const prepared = await r.commands.prepare('ik.robot.teach', r.commands.captureContext(r.viewer), legacy, r.viewer);
    expect(prepared).toMatchObject({ ok: true, args: { parentPath: r.registry.getAddressForNode(r.scene) } });
  });
  it('replays a recorded point on an existing path with an empty project parent', async () => {
    const r = await rig(true), recorder = new MacroRecorder(), book = macroBookOf(r.doc);
    recorder.start(r.doc, book, 'Append', { id: 'robot-doc', name: 'Robot program' });
    const step = await runCommandStep({ command: 'ik.robot.teach', args: { robotPath: r.robotPath, pathPath: 'Path0' },
      viewer: r.viewer, registry: r.commands, recorder, doc: r.doc });
    recorder.stop();
    expect(step).toMatchObject({ recorded: true, result: { ok: true }, args: { createPath: false } });
    await r.doc.undo();
    const legacy = { ...(step.args as object), parentPath: '' };
    const replay = await r.commands.execute('ik.robot.teach', legacy, { viewer: r.viewer, origin: 'mcp' });
    expect(replay).toMatchObject({ ok: true, value: { createdPath: false } });
    expect(r.a.path.targets).toHaveLength(2);
  });
  it('appends to an existing path and freezes the current rail value as Fixed', async () => {
    const r = await rig(true), previous = externalAxisHooks();
    const rail = new RVDrive(new Object3D()); rail.currentPosition = 123;
    setExternalAxisHooks({ ...previous, linkOf: robot => robot === r.a.robot ? { robot, drive: rail } as ExternalAxisLink : null } as ExternalAxisHooks);
    cleanups.push(() => setExternalAxisHooks(previous));
    expect((await r.teach()).ok).toBe(true); expect(r.a.path.targets).toHaveLength(2);
    const point = r.a.path.targets[1];
    expect(point.ExternalAxisMode).toBe('Fixed'); expect(point.ExternalAxisPos).toBe(123);
    expect(r.doc.opCount).toBe(1);
    await r.doc.undo(); expect(r.a.path.targets).toHaveLength(1);
    await r.doc.redo(); expect(r.a.path.targets[1].ExternalAxisPos).toBe(123);
  });
  it('uses the save rule on the command and refuses without any document mutation', async () => {
    const r = await rig(); pointEditorDocument.refusal = () => 'Save the document into a project before editing points';
    const args = { robotPath: r.robotPath };
    const enabled = r.commands.enabled('ik.robot.teach', args, r.viewer);
    expect(enabled).toEqual({ reason: 'Save the document into a project before editing points' });
    expect(await r.teach()).toMatchObject({ ok: false, reason: enabled !== true && enabled.reason });
    expect(r.doc.opCount).toBe(0); expect(r.a.robot.getPaths()).toHaveLength(0);
  });
});

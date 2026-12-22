// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Object3D } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';

let r: Awaited<ReturnType<typeof robotQuickDocumentRig>>;
beforeEach(async () => {
  r = await robotQuickDocumentRig();
  for (const drive of r.a.drives) { drive.TargetSpeed = 30; drive.UseAcceleration = false; }
  await r.commands.preload(['ik.target.setGrip', 'ik.path.run', 'ik.target.set']);
});
afterEach(() => r.dispose());

async function prepare(id: string, args: object) {
  expect(r.commands.enabled(id, args, r.viewer)).toBe(true);
  const result = await r.commands.prepare(id, r.commands.captureContext(r.viewer), args, r.viewer);
  if (!result.ok) throw new Error(result.reason);
  return result.args;
}
const execute = (id: string, args: unknown) => r.commands.execute(id, args, { viewer: r.viewer, origin: 'mcp' });

it('enables implicit export only for exactly one bound path and prepares its address', async () => {
  const id = 'ik.program.export', args = { vendor: 'abb-rapid' };
  await r.commands.preload([id]);
  const checkRefusal = async (code: string) => {
    const enabled = r.commands.enabled(id, args, r.viewer);
    expect(enabled).toMatchObject({ reason: expect.stringContaining(code) });
    expect(await r.commands.prepare(id, r.commands.captureContext(r.viewer), args, r.viewer))
      .toMatchObject({ ok: false, reason: enabled === true ? '' : enabled.reason });
  };
  r.a.path.unbindRobot(r.a.robot);
  try { await checkRefusal('target-not-found'); }
  finally { r.a.path.reapplyConfig('RobotIK'); }
  expect(await prepare(id, args)).toMatchObject({ pathPath: '#rig-8' });
  expect(await execute('ik.robot.teach', { robotPath: '#rig-1', createPath: true })).toMatchObject({ ok: true });
  await checkRefusal('target-ambiguous');
  expect(await prepare(id, { ...args, pathPath: 'Path0' })).toMatchObject({ pathPath: '#rig-8' });
});

it.each([true, false])('records both setGrip arguments and replays the resolved grip (address input=%s)', async address => {
  r.registry.registerScopeNames(r.scene, ['Model']);
  const grip = new Object3D(); grip.name = 'Hand'; grip.userData.realvirtual = { Grip: {} };
  setNodeId(grip, 'hand'); r.a.robot.node.add(grip);
  r.registry.registerNode('Robot0/Hand', grip); r.registry.registerSubtreeIds(grip);
  const instance = { node: grip };
  r.registry.register('Grip', 'Robot0/Hand', instance);
  const id = 'ik.target.setGrip', expected = { targetPath: '#rig-9', gripPath: '#hand' };
  const args = address ? expected : { targetPath: 'Target0', gripPath: 'Robot0/Hand' };
  const recorded = await prepare(id, args);
  expect(recorded).toEqual(expected);
  expect(await execute(id, args)).toMatchObject({ ok: true });
  expect(r.a.target.gripTarget).toBe(instance);
  expect(r.a.target.node.userData.realvirtual.IKTarget.gripTarget).toEqual({
    type: 'ComponentReference', componentType: 'Grip', address: '#hand',
  });
  const bad = { ...expected, gripPath: 'Hand' };
  const refusal = { reason: expect.stringMatching(/target-not-found.*Robot0\/Hand #hand/) };
  expect(r.commands.enabled(id, bad, r.viewer)).toMatchObject(refusal);
  expect(await r.commands.prepare(id, r.commands.captureContext(r.viewer), bad, r.viewer)).toMatchObject(refusal);
  expect(await execute(id, bad)).toMatchObject(refusal);
  expect(await execute(id, { ...expected, gripPath: null })).toMatchObject({ ok: true });
  expect(r.a.target.gripTarget).toBeNull();
});

it.each([true, false])('freezes authoring references and executes goTo (address input=%s)', async address => {
  const robotPath = '#rig-1', pathPath = '#rig-8', targetPath = '#rig-9';
  const byPath = { robotPath: 'Robot0', targetPath: 'Target0' };
  const go = await prepare('ik.robot.goTo', byPath);
  expect(go).toEqual({ robotPath, targetPath });
  expect(await prepare('ik.robot.goTo', go as object)).toEqual(go);
  expect(await prepare('ik.robot.teach', { robotPath, pathPath: 'Path0' })).toMatchObject({ robotPath, pathPath });
  expect(await prepare('ik.path.run', { robotPath, pathPath: 'Path0' })).toMatchObject({ robotPath, pathPath });
  expect(await prepare('ik.target.set', { targetPath: 'Target0', fieldsJson: '{"SpeedToTarget":0.5}' })).toMatchObject({ targetPath });
  expect(await execute('ik.robot.goTo', address ? go : byPath)).toMatchObject({ ok: true });
  for (let i = 0; i < 300; i++) r.tick(1 / 60);
  r.a.drives.forEach((drive, i) => expect(drive.currentPosition).toBeCloseTo(r.a.target.AxisPos[i], 4));
});

it('removes membership by address and refuses a dead reference at each entry', async () => {
  const id = 'ik.target.remove', args = { robotPath: '#rig-1', pathPath: '#rig-8', index: 0, keepNode: true };
  const bad = { ...args, pathPath: '#dead' };
  const refusal = { reason: expect.stringContaining('target-not-found') };
  expect(r.commands.enabled(id, bad, r.viewer)).toMatchObject(refusal);
  expect(await r.commands.prepare(id, r.commands.captureContext(r.viewer), bad, r.viewer)).toMatchObject(refusal);
  expect(await execute(id, bad)).toMatchObject(refusal);
  const recorded = await prepare(id, args);
  expect(recorded).toMatchObject(args);
  expect(await execute(id, recorded)).toMatchObject({ ok: true });
  expect(r.a.path.targets).toHaveLength(0);
  expect(r.registry.getNodeByAddress('rig-9')).toBe(r.a.target.node);
});

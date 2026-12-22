// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { genericRailRig } from './helpers/generic-rail-rig';
import { robotToolsViewer } from './helpers/robot-fk-oracle';
import { createRuntimeNode, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import type { ExternalSolveRequest } from '../src/core/engine/rv-ik-external-types';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { computeExternalAxisFrame } from '../src/core/engine/rv-external-axis-frame';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { activate as activateRobotTools } from '../src/features/robot-quick-program.body';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { isRailFrozen, freezeRailSolve, replayFrozenRail, type RailFrozen } from '../src/plugins/mcp-bridge/rv-mcp-robot-external';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroRecorder, macroJobs } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { replayMacro } from '../src/plugins/mcp-bridge/rv-mcp-macro-replay';

const state = vi.hoisted(() => ({ store: null as SceneStore | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
let rig: ReturnType<typeof genericRailRig> | undefined;
afterEach(() => {
  macroRecorder._resetForTest(); macroJobs._resetForTest(); setActiveAssetContext(null);
  state.store?.dispose(); state.store = null; rig?.dispose(); rig = undefined; robotTools.current = undefined;
  resetExternalAxisLinks(); releaseAllAxes(); resetProblemsForTests(); ikSolverRegistry.register(null);
  ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const A = [15, -25, 35, 20, -30, 10], B = [20, -20, 30, 15, -25, 5];
function poseArgs(world: Matrix4) {
  const p = new Vector3(), q = new Quaternion(), s = new Vector3(); world.decompose(p, q, s);
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  return { positionJson: JSON.stringify(p.toArray()), rotationJson: JSON.stringify([e.x, e.y, e.z].map(v => v * 180 / Math.PI)) };
}
function fixture(generic = true) {
  ensureIkCommandsRegistered(); vi.stubGlobal('__RV_RELEASED_GATES__', ['ik.externalAxis.genericAuto']);
  const f = rig = genericRailRig();
  const viewer = robotToolsViewer(f as unknown as LoadResult, f.scene);
  viewer.createComponentNode = (spec, nodeId) => !!createRuntimeNode(f, spec, nodeId);
  Object.assign(viewer, { currentModelRoot: f.root, modes: { activeMode: 'hmi' },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) }, getPlugin: () => true });
  activateRobotTools(viewer); // plan-2516: ik.target.set commits through the robot-tools transform participant
  const samples = [A, B].map((angles, i) => {
    const mm = i === 0 ? 700 : 900, tcp = chainFk(f.robot.getJointChain()!, angles).tcp;
    const frame = computeExternalAxisFrame(f.link)!;
    const pos = tcp.pos.map((v, j) => v + frame.direction[j] * mm * frame.unitsPerMm);
    const world = frame.f0World.clone().multiply(new Matrix4().compose(new Vector3(...pos as [number, number, number]),
      new Quaternion(...tcp.quat), new Vector3(1, 1, 1)));
    return { angles, mm, pos, world };
  });
  const solveExternal = vi.fn((r: ExternalSolveRequest) => {
    const sample = samples.find(s => Math.hypot(...s.pos.map((v, i) => v - r.pos[i])) < 1e-6);
    const ok = !!sample && (r.mode === 'Fixed' || !generic || r.allowGeneric === true);
    return { status: ok ? 'Ok' as const : 'UnsupportedGeometry' as const, externalAxisMm: sample?.mm ?? r.valueMm,
      solutions: ok ? [{ angles: [...sample!.angles], reachable: true }] : [],
      cost: 0, probes: 1, closedForm: !generic, generic: generic && r.mode === 'Auto' };
  });
  ikSolverRegistry.register({ tier: 'pro', maxRobots: Infinity, canBlend: true, solvePieper: () => [], solveCobot: () => [], solveExternal });
  f.target.node.position.setFromMatrixPosition(samples[0].world); f.target.node.quaternion.setFromRotationMatrix(samples[0].world);
  f.target.node.updateMatrixWorld(true); f.target.AxisPos = [...A];
  state.store = new SceneStore(viewer);
  state.store.markGlbActive('generic-rail.glb', 'Generic rail', { transient: true });
  const doc = state.store.document;
  const commands = new McpCommandTools(() => viewer), macros = new McpMacroTools(() => viewer);
  const run = async (id: string, args: Record<string, unknown>) => JSON.parse(await commands.webExecute(id, JSON.stringify(args)));
  return { ...f, viewer, doc, run, macros, samples, solveExternal };
}

it.each([false, true])('8-T9: real MCP add/set/solve replay with release off, provider absent=%s, zero solver calls', async absent => {
  const f = fixture();
  expect(JSON.parse(await f.macros.webMacroRecordStart('generic'))).toMatchObject({ recording: 'generic' });
  const add = await f.run('ik.target.add', { pathPath: 'Path', name: 'Added', ...poseArgs(f.samples[1].world),
    fieldsJson: '{"ExternalAxisMode":"Auto","ExternalAxisPos":700}' });
  expect(add).toMatchObject({ ok: true, value: { reachable: true, externalAxisMode: 'Auto', externalAxisMm: 900 } });
  expect(f.solveExternal.mock.calls[0][0]).toMatchObject({ kind: 'cobot', mode: 'Auto', allowGeneric: true });
  const targetPath = add.value.path;
  expect(await f.run('ik.target.set', { targetPath, ...poseArgs(f.samples[0].world) })).toMatchObject({ ok: true, value: { reachable: true } });
  expect(await f.run('ik.target.solve', { targetPath })).toMatchObject({ ok: true, value: { reachable: true } });
  expect(JSON.parse(await f.macros.webMacroRecordStop())).toMatchObject({ steps: 3 });
  const lines = macroBookOf(f.doc).macros.get('generic')!.steps;
  expect(lines.map(l => l.kind === 'command' ? l.command : l.kind)).toEqual(['ik.target.add', 'ik.target.set', 'ik.target.solve']);
  const addedAddress = f.registry.getAddressForNode(f.path.targets.find(t => t.node.name === 'Added')!.node);
  expect(addedAddress).toBe('#' + lines[0].args.nodeId);
  expect(lines[0].args.pathPath).toBe('#path');
  expect(lines.slice(1).map(l => l.args.targetPath)).toEqual([addedAddress, addedAddress]);
  expect(lines.map(l => l.args.railFrozen)).toEqual([
    expect.objectContaining({ angles: B, mm: 900, mode: 'Auto' }),
    expect.objectContaining({ angles: A, mm: 700, mode: 'Auto' }),
    expect.objectContaining({ angles: A, mm: 700, mode: 'Auto' }),
  ]);
  const recorded = JSON.stringify(lines);
  await f.doc.undo(); await f.doc.undo(); await f.doc.undo();
  f.rail.currentPosition = 2400; f.rail.applyToNode();
  f.joints.forEach((d, i) => { d.currentPosition = 150 + i; d.applyToNode(); }); f.root.updateMatrixWorld(true);
  vi.stubGlobal('__RV_RELEASED_GATES__', []); f.solveExternal.mockClear();
  if (absent) ikSolverRegistry.register(null);
  const created = vi.spyOn(f.viewer, 'createComponentNode');
  expect(await replayMacro(f.viewer, 'generic', { signal: new AbortController().signal })).toMatchObject({ ok: true });
  expect(f.solveExternal).not.toHaveBeenCalled();
  expect(created).toHaveBeenCalledTimes(1);
  expect(created.mock.calls[0][0].components.IKTarget.AxisPos).toEqual(B);
  const added = f.path.targets.find(t => t.node.name === 'Added')!;
  expect(f.registry.getAddressForNode(added.node)).toBe(addedAddress);
  expect(added.AxisPos).toEqual(A); expect(added.ExternalAxisPos).toBe(700); expect(added.ExternalAxisMode).toBe('Auto');
  expect(f.joints.map(d => d.currentPosition)).toEqual(A);
  const storedAngles: unknown[] = [];
  const collect = (op: (typeof f.doc.ops)[number]) => {
    if (op.kind === 'composite') op.ops.forEach(collect);
    else if (op.kind === 'addNode') storedAngles.push(op.spec.components.IKTarget.AxisPos);
    else if (op.kind === 'setField' && op.fieldName === 'AxisPos') storedAngles.push(op.value);
  };
  f.doc.ops.forEach(collect); expect(storedAngles).toEqual([B, A, A]);
  expect(JSON.stringify(lines)).toBe(recorded);
});
it('closed-form lines retain the old bytes; an old line still solves Fixed with its frozen reference', async () => {
  const f = fixture(false), reference = [...A];
  const frozen = freezeRailSolve(f.robot, f.samples[0].world, reference, undefined, 'Auto', 700)!;
  expect(JSON.stringify(frozen)).toBe(JSON.stringify({ reference, startMm: 700, mm: 700, mode: 'Auto' }));
  const old = JSON.parse(JSON.stringify(frozen));
  f.joints.forEach(d => { d.currentPosition = 200; }); f.rail.currentPosition = 2400;
  vi.stubGlobal('__RV_RELEASED_GATES__', []); f.solveExternal.mockClear();
  const result = await f.run('ik.target.solve', { targetPath: 'Path/Target', railFrozen: old });
  expect(result).toMatchObject({ ok: true, value: { reachable: true } });
  expect(f.solveExternal).toHaveBeenCalledTimes(1);
  expect(f.solveExternal.mock.calls[0][0]).toMatchObject({ mode: 'Fixed', valueMm: 700, previousJoints: reference });
  expect(f.target.AxisPos).toEqual(A);
});
it('railFrozen: null replays as an old line with the stored Fixed rail value', async () => {
  const f = fixture(false);
  expect(JSON.parse(await f.macros.webMacroRecordStart('legacy-null'))).toMatchObject({ recording: 'legacy-null' });
  expect(await f.run('ik.target.solve', { targetPath: 'Path/Target' })).toMatchObject({ ok: true });
  expect(JSON.parse(await f.macros.webMacroRecordStop())).toMatchObject({ steps: 1 });
  const line = macroBookOf(f.doc).macros.get('legacy-null')!.steps[0];
  line.args.railFrozen = null;
  delete line.args.frozenAngles;
  // Old lines have no solved rail payload, and use their target's stored Fixed choice.
  f.target.ExternalAxisMode = 'Fixed'; f.target.ExternalAxisPos = 700;
  f.rail.currentPosition = 2400;
  vi.stubGlobal('__RV_RELEASED_GATES__', []); f.solveExternal.mockClear();
  expect(await replayMacro(f.viewer, 'legacy-null', { signal: new AbortController().signal })).toMatchObject({ ok: true });
  expect(f.solveExternal).toHaveBeenCalledTimes(1);
  expect(f.solveExternal.mock.calls[0][0]).toMatchObject({ mode: 'Fixed', valueMm: 700 });
  expect(f.target.AxisPos).toEqual(A); expect(f.target.ExternalAxisPos).toBe(700);
});
it.each(['add', 'set', 'solve'])('%s refuses an FK mismatch even with allowUnreachable and makes no edits', async command => {
  const f = fixture();
  const angles = [...A]; angles[0] += 10;
  const railFrozen: RailFrozen = { angles, reference: A, startMm: 700, mm: 700, mode: 'Auto' };
  const args = command === 'add' ? { pathPath: 'Path', name: 'Bad', ...poseArgs(f.samples[0].world) }
    : command === 'set' ? { targetPath: 'Path/Target', ...poseArgs(f.samples[0].world) } : { targetPath: 'Path/Target' };
  f.solveExternal.mockClear(); const before = f.doc.ops.length;
  expect(await f.run(`ik.target.${command}`, { ...args, railFrozen, allowUnreachable: true }))
    .toMatchObject({ ok: false, details: { code: 'frozen-angles-mismatch' } });
  expect(f.doc.ops).toHaveLength(before); expect(f.target.AxisPos).toEqual(A); expect(f.solveExternal).not.toHaveBeenCalled();
});
it.each(['add', 'set', 'solve'])('%s rejects malformed frozen angles before any solver or edit', async command => {
  const f = fixture();
  const args = command === 'add' ? { pathPath: 'Path', ...poseArgs(f.samples[0].world) }
    : command === 'set' ? { targetPath: 'Path/Target', ...poseArgs(f.samples[0].world) } : { targetPath: 'Path/Target' };
  const railFrozen = { reference: A, startMm: 700, mm: 700, mode: 'Auto', angles: [1, 2, 3] };
  expect(await f.run(`ik.target.${command}`, { ...args, railFrozen, allowUnreachable: true })).toMatchObject({ ok: false, details: { code: 'invalid-rail-frozen' } });
  expect(f.doc.ops).toHaveLength(0); expect(f.solveExternal).not.toHaveBeenCalled();
});
it.each(['joint limit', 'rail limit', 'orientation', 'missing rail'])('frozen replay refuses %s', reason => {
  const f = fixture();
  const frozen: RailFrozen = { angles: [...A], reference: [...A], startMm: 700, mm: 700, mode: 'Auto' };
  const world = f.samples[0].world.clone();
  if (reason === 'joint limit') { f.joints[0].LowerLimit = 0; f.joints[0].UpperLimit = 10; }
  if (reason === 'rail limit') f.rail.UpperLimit = 600;
  if (reason === 'orientation') world.multiply(new Matrix4().makeRotationX(.02));
  if (reason === 'missing rail') resetExternalAxisLinks();
  expect(replayFrozenRail(f.robot, world, frozen)).toMatchObject({ reachable: false, refusalCode: 'frozen-angles-mismatch' });
  expect(f.solveExternal).not.toHaveBeenCalled();
});
it('validates optional angles without changing old lines', () => {
  const old = { reference: A, startMm: 700, mm: 700, mode: 'Auto' };
  expect(isRailFrozen(old)).toBe(true); expect(isRailFrozen({ ...old, angles: A })).toBe(true);
  for (const angles of [undefined, null, [], A.slice(1), [...A, 0], [NaN, ...A.slice(1)], [Infinity, ...A.slice(1)], ['1', ...A.slice(1)], new Array(6)]) {
    expect(isRailFrozen({ ...old, angles })).toBe(false);
  }
  expect(isRailFrozen({ ...old, reference: new Array(6) })).toBe(false);
  expect(isRailFrozen({ ...old, mm: null, angles: A })).toBe(false);
});
it('the replay helper identifies malformed data before checking limits or FK', () => {
  const f = fixture();
  const frozen = { reference: A, startMm: 700, mm: 700, mode: 'Auto', angles: [1, 2, 3] } as RailFrozen;
  expect(replayFrozenRail(f.robot, f.samples[0].world, frozen))
    .toMatchObject({ reachable: false, refusalCode: 'invalid-rail-frozen' });
  expect(f.solveExternal).not.toHaveBeenCalled();
});

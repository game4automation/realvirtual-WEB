// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real command doors and loader; the shared FK oracle checks plumbing, not WASM accuracy. */
import { afterEach, expect, it, vi } from 'vitest';
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { applyAnglesToDrives, currentDriveAngles } from '../src/core/engine/rv-ik-authoring';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import type { RVExternalAxis } from '../src/core/engine/rv-external-axis';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { executeValue } from './helpers/execute-value';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';

let rig: Awaited<ReturnType<typeof authoringRailFixture>> | null = null;
const state = vi.hoisted(() => ({ store: null as SceneStore | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
afterEach(() => {
  macroRecorder._resetForTest(); macroJobs._resetForTest();
  setActiveAssetContext(null); setActiveEditTarget(null);
  state.store?.dispose(); state.store = null; rig?.boot.h.dispose(); rig = null;
  resetExternalAxisLinks(); resetProblemsForTests();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

async function setup(withRail = true) {
  ensureIkCommandsRegistered(); rig = await authoringRailFixture(withRail);
  // The component trigger now installs the visualizer even without app boot.
  // Isolate command solves from its independent background reachability checks.
  rig.viewer.setPluginUserEnabled('ik-path-visualizer', false);
  rig.requests.length = 0;
  setActiveAssetContext(null); setActiveEditTarget(null);
  state.store = new SceneStore(rig.viewer);
  applyAnglesToDrives(rig.robot, INITIAL);
  return rig;
}

function pose(world: Matrix4) {
  const p = new Vector3(), q = new Quaternion(); world.decompose(p, q, new Vector3());
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  return { positionJson: JSON.stringify(p.toArray()), rotationJson: JSON.stringify([e.x, e.y, e.z].map(v => v * 180 / Math.PI)) };
}

async function query(command: string, args: Record<string, unknown> = {}, expectOk = true) {
  const result = JSON.parse(await new McpCommandTools(() => rig!.viewer).webQuery(command, JSON.stringify(args)));
  // A check may fail on purpose (an unreachable waypoint); its report is still the value.
  expect(result.ok).toBe(expectOk);
  return result.value;
}

it.each(['default', 'Fixed', 'Auto'] as const)('moveTcp applies six joints and the matching rail without history or macro recording (%s)', async mode => {
  const e = await setup();
  const mm = mode === 'default' ? 1700 : mode === 'Fixed' ? 500 : 900;
  const world = e.teach(MOVED, mm);
  const drives = [...e.robot.getAxisDrives(), e.rail];
  const applied = drives.map(d => vi.spyOn(d, 'applyToNode'));
  const authored = JSON.stringify(e.target.node.userData.realvirtual);
  const document = state.store!.document;
  const macros = new McpMacroTools(() => e.viewer);
  expect(JSON.parse(await macros.webMacroRecordStart('jog'))).toMatchObject({ recording: 'jog' });
  const history = document.captureHistory();
  const args = { ...pose(world), ...(mode === 'default' ? {} : { externalAxisMode: mode, externalAxisPos: mode === 'Auto' ? 1234 : mm }) };
  const result = JSON.parse(await executeValue(e.viewer, 'ik.robot.moveTcp', args));
  expect(result).toMatchObject({ ok: true, reachable: true, applied: true, axisPos: MOVED,
    externalAxisMode: mode === 'default' ? 'Fixed' : mode, externalAxisMm: mm });
  expect(e.requests).toHaveLength(1);
  expect(e.requests[0]).toMatchObject({ mode: mode === 'default' ? 'Fixed' : mode,
    valueMm: mode === 'default' ? 1700 : mode === 'Auto' ? 1234 : 500 });
  expect(drives.map(d => d.currentPosition)).toEqual([...MOVED, mm]);
  expect(drives.every(d => !d.positionOverwrite)).toBe(true);
  applied.forEach(spy => expect(spy).toHaveBeenCalled());
  expect(result.verify.positionErrorMm).toBeLessThan(1e-6);
  expect(result.verify.orientationErrorDeg).toBeLessThan(1e-4);
  // Verify in world space as well: a stale frozen robot base would miss by the rail displacement.
  const fk = chainFk(e.chain, currentDriveAngles(e.robot)).tcp;
  const actual = new Vector3(...fk.pos).applyMatrix4(e.robot.node.matrixWorld);
  expect(actual.distanceTo(new Vector3().setFromMatrixPosition(world))).toBeLessThan(1e-9);
  expect(JSON.stringify(e.target.node.userData.realvirtual)).toBe(authored);
  expect(document.captureHistory()).toEqual(history);
  expect(JSON.parse(await macros.webMacroRecordStop())).toMatchObject({ steps: 0 });
  expect(macroBookOf(document).macros.get('jog')!.steps).toEqual([]);
  expect(commandRegistry.get('ik.robot.moveTcp')).toMatchObject({ toolClass: 'sim', macro: false });
});

it('moveTcp without a rail keeps the six-axis result and drive transforms exactly (F15)', async () => {
  const e = await setup(false);
  const drives = e.robot.getAxisDrives();
  const matrices = () => drives.map(d => { d.node.updateMatrix(); return d.node.matrix.elements.slice(); });
  // The existing six-axis application is the reference for every bit of the applied local matrices.
  applyAnglesToDrives(e.robot, MOVED);
  const expectedMatrices = matrices();
  applyAnglesToDrives(e.robot, INITIAL);
  const args = pose(e.movedWorld);
  const baseline = JSON.parse(await executeValue(e.viewer, 'ik.robot.moveTcp', args));
  expect(baseline).toMatchObject({ ok: true, reachable: true, applied: true, axisPos: MOVED,
    solutionCount: 1, solveFrame: 'chain', solver: 'cobot', refusal: null, code: null, tier: 'pro' });
  expect(currentDriveAngles(e.robot)).toEqual(MOVED);
  expect(matrices()).toEqual(expectedMatrices);
  expect(baseline).not.toHaveProperty('externalAxisMm');
  expect(baseline).not.toHaveProperty('externalAxisMode');
  expect(e.rail.currentPosition).toBe(0);
  applyAnglesToDrives(e.robot, INITIAL);
  // Optional rail arguments are inert without an ExternalAxis; compare the complete serialized response.
  const again = JSON.parse(await executeValue(e.viewer, 'ik.robot.moveTcp', { ...args, externalAxisMode: 'Auto', externalAxisPos: 900 }));
  expect(JSON.stringify(again)).toBe(JSON.stringify(baseline));
  expect(matrices()).toEqual(expectedMatrices);
  expect(e.requests).toEqual([]);
  expect(state.store!.document.ops).toEqual([]);
});

it('moveTcp rejects an invalid rail mode without moving', async () => {
  const e = await setup();
  const before = [...currentDriveAngles(e.robot), e.rail.currentPosition];
  expect(JSON.parse(await executeValue(e.viewer, 'ik.robot.moveTcp', { ...pose(e.movedWorld), externalAxisMode: 'Sideways' })))
    .toMatchObject({ error: expect.any(String) });
  expect([...currentDriveAngles(e.robot), e.rail.currentPosition]).toEqual(before);
  expect(e.requests).toEqual([]);
  expect(state.store!.document.ops).toEqual([]);
});

it('chain reports the addressed rail, direction in the chain frame, mm limits and unusable reason through web_query', async () => {
  const e = await setup();
  const history = state.store!.document.captureHistory();
  const before = [...currentDriveAngles(e.robot), e.rail.currentPosition];
  expect(await query('ik.robot.chain')).toMatchObject({ axisCount: 6, externalAxis: {
    drive: e.registry.getPathForNode(e.rail.node), driveAddress: '#nid-rail', role: 'RobotBase',
    direction: [-1, 0, 0], limitsMm: { lowerMm: 0, upperMm: 3000 }, unusable: null,
  } });
  expect([...currentDriveAngles(e.robot), e.rail.currentPosition]).toEqual(before);
  expect(state.store!.document.captureHistory()).toEqual(history);
  e.rail.Direction = DriveDirection.RotationX;
  e.registry.getAll<RVExternalAxis>('ExternalAxis')[0].instance.refresh();
  expect(await query('ik.robot.chain')).toMatchObject({ externalAxis: { driveAddress: '#nid-rail', direction: null, unusable: 'drive-not-linear' } });
});

it.each([[0, true], [500, true], [3000, true], [-1, false], [3001, false]])('path.check reports stored rail %s and its inclusive Drive limit status', async (mm, within) => {
  const e = await setup();
  e.target.ExternalAxisPos = mm as number;
  const before = [...currentDriveAngles(e.robot), e.rail.currentPosition];
  const history = state.store!.document.captureHistory();
  // Taught at 500 mm: only there are the stored angles reachable; every other stored value is a named refusal.
  const result = await query('ik.path.check', {}, mm === 500);
  expect(result.targets[0]).toMatchObject({ externalAxisMm: mm, externalAxisMode: 'Auto', externalAxisWithinLimits: within,
    reachable: mm === 500, ...(mm === 500 ? {} : { code: 'unreachable' }) });
  expect(e.requests[0]).toMatchObject({ mode: 'Fixed', valueMm: mm });
  expect([...currentDriveAngles(e.robot), e.rail.currentPosition]).toEqual(before);
  expect(state.store!.document.captureHistory()).toEqual(history);
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Matrix4, Quaternion, Vector3 } from 'three';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { chainFk, orientationErrorDeg, positionErrorMm } from '../src/core/engine/rv-robot-fk';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { solveExternalForRobot } from '../src/core/engine/rv-ik-external-solve';
import { registerExternalAxisLink, resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import '../src/core/engine/rv-external-axis';
import { refreshWorldMatrix } from '../src/core/engine/rv-world-matrix';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { robotTree, tcpNode, tcpViewer, robots, toolUrl } from './helpers/robot-tool-tcp-viewer-fixture';

vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
const solver = new WasmIKSolver();
const cleanups: Array<() => void> = [];
const seed = [25, 35, -30, 40, 45, -20];
beforeAll(async () => { await solver.load(); });
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
  ikSolverRegistry.register(solver);
  expect(ikSolverRegistry.canSolveCobot).toBe(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanups.splice(0).reverse().forEach(fn => fn());
  resetExternalAxisLinks(); setRobotToolTcpProvider(null);
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  vi.unstubAllGlobals();
});

async function rig(rotation = 0) {
  const h = await tcpViewer(); cleanups.push(() => h.dispose());
  const url = await toolUrl(1, .2); cleanups.push(() => URL.revokeObjectURL(url));
  const tree = robotTree(url);
  tree.userData.realvirtual.RobotIK.WristType = 'NonSpherical';
  const world = new Group(); world.name = 'Cell';
  const railBase = new Group(); railBase.name = 'RailBase';
  const railNode = tcpNode('Rail', 'rail', { Drive: { Direction: 'LinearX', UseLimits: true,
    LowerLimit: -1000, UpperLimit: 1000 } });
  world.add(railBase); railBase.add(railNode); railNode.add(tree);
  tree.rotation.z = rotation; tree.position.set(.13, -.2, .07);
  await h.viewer.loadModel('synthetic-socket-arm.glb', { data: await objectToGlb(world), preserveHierarchy: true });
  await h.viewer.whenSceneReady();
  const robot = robots(h)[0];
  const rail = h.viewer.drives.find(d => d.node.name === 'Rail')!;
  expect(rail).toBeDefined();
  const chain = robot.getJointChain()!;
  expect(chain.toolTcp).toBe(true); expect(robot.getOpwParams()).toBeNull();
  return { h, robot, rail, chain };
}

function localPose(chain: Parameters<typeof chainFk>[0], angles: number[]) {
  const tcp = chainFk(chain, angles).tcp;
  return new Matrix4().compose(new Vector3(...tcp.pos), new Quaternion(...tcp.quat), new Vector3(1, 1, 1));
}

function closes(chain: Parameters<typeof chainFk>[0], angles: number[] | null, target: Matrix4) {
  expect(angles).not.toBeNull();
  const tcp = chainFk(chain, angles!).tcp;
  const p = new Vector3(), q = new Quaternion(); target.decompose(p, q, new Vector3());
  expect(positionErrorMm(tcp.pos, p.toArray())).toBeLessThanOrEqual(.1);
  expect(orientationErrorDeg(tcp.quat, q.toArray())).toBeLessThanOrEqual(.05);
}

describe('#725 socket TCP with real Cobot WASM', () => {
  it('solves directly without a rail link', async () => {
    const { robot, chain } = await rig();
    robot.node.updateWorldMatrix(true, false);
    const local = localPose(chain, seed);
    const result = solveRobotToWorldPose(robot, robot.node.matrixWorld.clone().multiply(local), seed);
    expect(result.reachable).toBe(true); closes(chain, result.angles, local);
  });

  it.each([0, Math.PI])('Fixed authoring closes current pose and five grid poses after placement rotation %s', async rotation => {
    const { robot, rail, chain } = await rig(rotation);
    const unlink = registerExternalAxisLink({ robot, drive: rail, unusable: null }); cleanups.push(unlink);
    // Nonzero fixed rail, with a rotated robot relative to the rail, exercises F0 -> Basis(e).
    rail.currentPosition = 275; rail.applyToNode();
    robot.getAxisDrives().forEach((d, i) => { d.currentPosition = seed[i]; d.applyToNode(); });
    // Loaded nodes have frozen matrices; refresh the complete parent chain after moving drives.
    refreshWorldMatrix(robot.node);
    const tcp = robot.getTcpNode()!; refreshWorldMatrix(tcp);
    const current = solveRobotToWorldPose(robot, tcp.matrixWorld.clone(), seed, undefined,
      { external: { mode: 'Fixed', valueMm: 275 } });
    expect(current.reachable).toBe(true);
    closes(chain, current.angles, robot.node.matrixWorld.clone().invert().multiply(tcp.matrixWorld));
    let previous = seed;
    for (const delta of [-2, -1, 0, 1, 2]) {
      const axes = seed.map((a, i) => a + (i === 1 ? delta : 0));
      const local = localPose(chain, axes);
      const result = solveRobotToWorldPose(robot, robot.node.matrixWorld.clone().multiply(local), previous, undefined,
        { external: { mode: 'Fixed', valueMm: 275 } });
      expect(result.reachable).toBe(true); closes(chain, result.angles, local); previous = result.angles!;
    }
  });

  it.each(['Unreachable', 'falseOk'] as const)('retries %s and rejects nonclosing numeric results and limits', async failure => {
    const { robot, chain } = await rig();
    const tcp = chainFk(chain, seed).tcp;
    vi.spyOn(solver, 'solveExternal').mockReturnValue({ status: failure === 'falseOk' ? 'Ok' : failure,
      externalAxisMm: 250, solutions: [{ reachable: true, angles: [0, 0, 0, 0, 0, 0] }],
      cost: 0, probes: 1, closedForm: false });
    const numeric = vi.spyOn(solver, 'solveCobot');
    const options = { mode: 'Fixed' as const, valueMm: 250, lowerMm: -1000, upperMm: 1000,
      direction: [1, 0, 0] as [number, number, number], reference: seed };
    const pos: [number, number, number] = [tcp.pos[0] + .25, tcp.pos[1], tcp.pos[2]];
    const result = solveExternalForRobot(robot, pos, tcp.quat, options)!;
    expect(result.status).toBe('Ok'); expect(result.closedForm).toBe(false);
    closes(chain, result.angles, localPose(chain, seed));
    expect(numeric.mock.calls[0][3]?.warmStart).toEqual(Float64Array.from(seed));
    numeric.mockReturnValue([{ reachable: true, angles: seed }]);
    const limited = solveExternalForRobot(robot, pos, tcp.quat, { ...options,
      jointLimits: { lower: new Array(6).fill(-1), upper: new Array(6).fill(1) } })!;
    expect(limited.status).toBe('Unreachable'); expect(limited.angles).toBeNull();
    numeric.mockReturnValue([{ reachable: true, angles: [0, 0, 0, 0, 0, 0] }]);
    expect(solveExternalForRobot(robot, pos, tcp.quat, options)!.status).toBe('Unreachable');
  });

  it('save after solving preserves authored TCP/ToolOffset and adds no derived fields', async () => {
    const { h, robot, chain } = await rig();
    const root = h.viewer.currentModelRoot!;
    const before = parseGlbChunks(await exportAssetGlb(root)).json;
    robot.node.updateWorldMatrix(true, false);
    const unlink = registerExternalAxisLink({ robot, drive: h.viewer.drives.find(d => d.node.name === 'Rail')!, unusable: null });
    cleanups.push(unlink);
    expect(solveRobotToWorldPose(robot, robot.node.matrixWorld.clone().multiply(localPose(chain, seed)), seed,
      undefined, { external: { mode: 'Fixed', valueMm: 0 } }).reachable).toBe(true);
    const after = parseGlbChunks(await exportAssetGlb(root)).json;
    const fields = (json: unknown) => {
      const found: unknown[] = [];
      const walk = (v: unknown): void => {
        if (!v || typeof v !== 'object') return;
        for (const [k, child] of Object.entries(v)) {
          if (k === 'TCP' || k === 'ToolOffset') found.push([k, child]);
          walk(child);
        }
      };
      walk(json); return found;
    };
    expect(JSON.stringify(after)).toContain('AssetReference');
    expect(fields(after)).toEqual(fields(before));
  });
});


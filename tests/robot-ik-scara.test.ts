// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Matrix4, Quaternion, Scene, Vector3 } from 'three';
import scaraUrl from '../../realvirtual-WebViewer-Private~/tests/fixtures/robots/Autonox-sCara4-600-1kg.glb?url';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { ikSolverRegistry, isSerialChain, solveChainForRobot } from '../src/core/engine/rv-ik-solver';
import { chainFk, orientationErrorDeg } from '../src/core/engine/rv-robot-fk';
import { buildRobotIkRigFields, deriveSerialAxisChain } from '../src/core/engine/rv-robot-rig';
import { applyAnglesToDrives, solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { linAvailable, linSolveStep } from '../src/core/engine/rv-ik-path';
import { parentOfForRegistry } from '../src/core/engine/rv-kinematic-logical-parents';
import { refreshWorldMatrix } from '../src/core/engine/rv-world-matrix';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVDrive } from '../src/core/engine/rv-drive';

/** Author only the ordinary RobotIK references in a transient copy of the fixture.
 * This lets the real bake claim the TCP before it drops the unclaimed source tree.
 * The asset on disk is untouched; all kinematic parameters come from production derivation.
 */
function withRig(bytes: ArrayBuffer): ArrayBuffer {
  const view = new DataView(bytes), length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
  const nodes = json.nodes as Array<{ name?: string; extras?: { realvirtual?: Record<string, unknown> } }>;
  const axisNodes = nodes.filter(n => n.extras?.realvirtual?.Drive);
  expect(axisNodes).toHaveLength(4);
  const id = (n: typeof nodes[number]) => n.extras!.realvirtual!.NodeId as string;
  const tcp = nodes.find(n => n.name === 'TCP')!; expect(tcp).toBeDefined();
  const root = nodes[json.scenes[json.scene ?? 0].nodes[0]];
  root.extras ??= {}; root.extras.realvirtual ??= {};
  root.extras.realvirtual.RobotIK = {
    Axis: axisNodes.map(n => ({ type: 'ComponentReference', componentType: 'Drive', address: `#${id(n)}` })),
    TCP: { address: `#${id(tcp)}` }, TcpOrientationSource: 'TcpNode',
  };
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const padded = (encoded.length + 3) & ~3, rest = new Uint8Array(bytes, 20 + length);
  const out = new Uint8Array(20 + padded + rest.length), header = new DataView(out.buffer);
  out.set(new Uint8Array(bytes, 0, 20)); header.setUint32(8, out.length, true); header.setUint32(12, padded, true);
  out.fill(32, 20, 20 + padded); out.set(encoded, 20); out.set(rest, 20 + padded);
  return out.buffer;
}

const samples = [[15, -30, -30, 20], [-25, 40, -100, -45], [50, -65, -175, 60], [-70, 75, -5, 35], [30, 55, -120, -80]];
let provider: WasmIKSolver;
let data: ArrayBuffer;
beforeAll(async () => {
  provider = new WasmIKSolver(); await provider.load();
  ikSolverRegistry.register(provider); expect(ikSolverRegistry.canSolveChain).toBe(true);
  data = withRig(await (await fetch(scaraUrl)).arrayBuffer());
}, 120_000);
afterAll(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });

async function load() {
  ikSolverRegistry.resetLiveSolveClaims();
  const scene = new Scene();
  const loaded = await loadBakedGLB(scaraUrl, scene, { data: data.slice(0) });
  const robots = loaded.registry.getAll<RVRobotIK>('RobotIK'); expect(robots).toHaveLength(1);
  const robot = robots[0].instance;
  const chain = robot.getJointChain(); expect(isSerialChain(chain)).toBe(true);
  if (!isSerialChain(chain)) throw Error('SCARA chain missing');
  expect([...chain.axisKind]).toEqual([0, 0, 1, 0]); expect(robot.getAxisDrives()).toHaveLength(4);
  return { loaded, scene, robot, chain };
}

function targetWorld(robot: RVRobotIK, values: number[]): Matrix4 {
  const pose = chainFk(robot.getJointChain()!, values).tcp;
  return new Matrix4().compose(new Vector3(...pose.pos), new Quaternion(...pose.quat), new Vector3(1, 1, 1)).premultiply(robot.node.matrixWorld);
}

function verifyActual(robot: RVRobotIK, target: Matrix4, tolerance = .01) {
  const tcp = robot.getTcpNode()!; expect(tcp).not.toBeNull(); refreshWorldMatrix(tcp);
  const actualP = new Vector3().setFromMatrixPosition(tcp.matrixWorld), wantedP = new Vector3().setFromMatrixPosition(target);
  const p = new Vector3(), q = new Quaternion(), scale = new Vector3();
  tcp.matrixWorld.decompose(p, q, scale);
  const wantedQ = new Quaternion(); target.decompose(p, wantedQ, scale);
  expect(actualP.distanceTo(wantedP) * 1000).toBeLessThan(tolerance);
  expect(orientationErrorDeg(q.toArray(), wantedQ.toArray())).toBeLessThan(tolerance);
}

describe('plan-2306 Autonox SCARA with the real private provider', () => {
  it('bakes, derives four rig entries and reaches five position/yaw targets within 0.01 mm/deg', async () => {
    const { loaded, robot } = await load();
    const derivation = deriveSerialAxisChain(robot.node, loaded.registry.getAll<RVDrive>('Drive').map(e => e.instance), parentOfForRegistry(loaded.registry));
    expect(derivation.failure).toBeNull();
    const fields = buildRobotIkRigFields(loaded.registry, derivation); expect('error' in fields).toBe(false);
    if ('error' in fields) throw Error(fields.error); expect(fields.Axis).toHaveLength(4);
    for (const values of samples) {
      const target = targetWorld(robot, values);
      const solved = solveRobotToWorldPose(robot, target, robot.getAxisDrives().map(d => d.currentPosition));
      expect(solved.solver).toBe('chain'); expect(solved.reachable, solved.refusal ?? '').toBe(true);
      expect(solved.angles).toHaveLength(4);
      solved.angles!.forEach((v, i) => { const d = robot.getAxisDrives()[i]; expect(v).toBeGreaterThanOrEqual(d.LowerLimit); expect(v).toBeLessThanOrEqual(d.UpperLimit); });
      expect(applyAnglesToDrives(robot, solved.angles!)).toBe(true); verifyActual(robot, target);
    }
  }, 120_000);
  it('uses physical mm at scale 0.001, then refreshes the cached factor after a scale change', async () => {
    const { robot, chain } = await load();
    const placement = robot.node.parent!;
    placement.rotation.set(.2, -.3, .1);
    for (const scale of [.001, .002]) {
      placement.scale.setScalar(scale); placement.updateMatrixWorld(true);
      const target = targetWorld(robot, samples[1]);
      expect(robot.getJointChain()).toBe(chain);
      const solved = solveRobotToWorldPose(robot, target, samples[1]);
      expect(solved.reachable, solved.refusal ?? '').toBe(true);
      expect(applyAnglesToDrives(robot, solved.angles!)).toBe(true); verifyActual(robot, target);
    }
  }, 120_000);
  it('reports a tilted target as orientation not controllable', async () => {
    const { robot } = await load();
    const tilt = targetWorld(robot, samples[0]).multiply(new Matrix4().makeRotationX(.2));
    expect(solveRobotToWorldPose(robot, tilt, samples[0]).refusal).toBe('orientation not controllable');
  }, 120_000);
  it('routes a continuous LIN segment through solveChain and closes every sample', async () => {
    const { robot, chain } = await load();
    const start = chainFk(chain, samples[0]).tcp, end = chainFk(chain, samples[1]).tcp;
    expect(linAvailable(robot, 4)).toBe(true); expect(ikSolverRegistry.claimLiveSolve(robot.node.uuid)).toBe(true);
    let seed = [...samples[0]]; const warm = new Float64Array(4);
    const p = new Vector3(), q = new Quaternion();
    for (let i = 0; i <= 20; i++) {
      const t = i / 20; p.lerpVectors(new Vector3(...start.pos), new Vector3(...end.pos), t); q.slerpQuaternions(new Quaternion(...start.quat), new Quaternion(...end.quat), t);
      const values = linSolveStep(robot, p.toArray(), q.toArray(), seed, warm, {}); expect(values).not.toBeNull();
      seed = values!; expect(applyAnglesToDrives(robot, seed)).toBe(true);
      const target = new Matrix4().compose(p, q, new Vector3(1, 1, 1)).premultiply(robot.node.matrixWorld); verifyActual(robot, target);
    }
  }, 120_000);
  it('keeps warm solve median below 1 ms plus 0.5 ms browser scheduling/guard allowance', async () => {
    const { robot, chain } = await load();
    const pose = chainFk(chain, samples[0]).tcp, opts = { warmStart: Float64Array.from(samples[0]) };
    for (let i = 0; i < 20; i++) solveChainForRobot(robot, pose.pos, pose.quat, opts);
    const times: number[] = [];
    for (let i = 0; i < 101; i++) {
      const t = performance.now(); const result = solveChainForRobot(robot, pose.pos, pose.quat, opts); times.push(performance.now() - t);
      expect(result?.some(s => s.reachable)).toBe(true);
    }
    times.sort((a, b) => a - b); expect(times[50]).toBeLessThan(1.5);
  }, 120_000);
});

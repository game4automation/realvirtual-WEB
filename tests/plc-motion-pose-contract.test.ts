// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * @rv-requires-private
 * plan-2379 Phase 0 regression guard: real pro-tier solver and private UR10e assets.
 * Exercises the existing IK seam, independently of Phase 2 PLC robot support.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Euler, Matrix4, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { ikSolverRegistry, isSerialChain, type JointChainParams } from '../src/core/engine/rv-ik-solver';
import { chainFk, orientationErrorDeg, positionErrorMm, type RobotPose, type Quat } from '../src/core/engine/rv-robot-fk';
import { chainToPose, poseToChain } from '../src/core/engine/rv-robot-pose';
import { deriveSerialAxisChain, chainFromDerivation, measureWristType, chainGeometry, estimateOpwFromChain } from '../src/core/engine/rv-robot-rig';
import { applyAnglesToDrives, solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { linAvailable, linSolveStep, linMaxJump } from '../src/core/engine/rv-ik-path';
import { parentOfForRegistry } from '../src/core/engine/rv-kinematic-logical-parents';
import { refreshWorldMatrix } from '../src/core/engine/rv-world-matrix';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { RVMotionKinematics, robotAxisConfiguration } from '@rv-private/plc/rv-motion-kinematics';
import { LinearSegment } from '@rv-private/plc/rv-motion-path';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import type { RVMotionKernel } from '@rv-private/plc/rv-motion-kernel';
import { WasmSmoothMotionProvider } from '@rv-private/smooth-motion/rv-smooth-motion-provider';
import { applySchema, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';
import pre561 from '../../realvirtual-WebViewer-Private~/tests/fixtures/ur10e-packing/poses-packing.pre-561.json';

const GLB = '/private-assets/UR10e-Workcell/robot/UR10e.glb';
const POSES = '/private-assets/UR10e-Workcell/plc/poses-packing.json';
const TCP_ID = '5a2379f0-0000-4000-8000-000000002379';
const TOOL_M = 0.137;
const D2R = Math.PI / 180;
type MotionPose = [number, number, number, number, number, number];

type RigNode = {
  name?: string; children?: number[]; translation?: number[];
  extras?: { realvirtual?: Record<string, unknown> & { NodeId?: string } };
};
type RigJson = { nodes: RigNode[]; scenes: { nodes: number[] }[]; scene?: number };

/** Edit only a transient GLB copy; the private fixture on disk stays unchanged. */
function edit(bytes: ArrayBuffer, fn: (json: RigJson) => void): ArrayBuffer {
  const view = new DataView(bytes), length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length))) as RigJson;
  fn(json);
  const encoded = new TextEncoder().encode(JSON.stringify(json));
  const padded = (encoded.length + 3) & ~3, rest = new Uint8Array(bytes, 20 + length);
  const result = new Uint8Array(20 + padded + rest.length), header = new DataView(result.buffer);
  result.set(new Uint8Array(bytes, 0, 20)); header.setUint32(8, result.length, true); header.setUint32(12, padded, true);
  result.fill(32, 20, 20 + padded); result.set(encoded, 20); result.set(rest, 20 + padded);
  return result.buffer;
}

const AXES = ['shoulder_pan', 'shoulder_lift', 'elbow', 'wrist_1', 'wrist_2', 'wrist_3'];
function withRig(bytes: ArrayBuffer, tcpAxis: number[] | null, fields: Record<string, unknown> = {}): ArrayBuffer {
  return edit(bytes, json => {
    const nodes = json.nodes;
    const id = (node: RigNode) => node.extras!.realvirtual!.NodeId!;
    const axes = AXES.map(name => nodes.find(node => node.name === name)!);
    expect(axes.every(Boolean)).toBe(true);
    const tool0 = nodes.find(node => node.name === 'tool0')!;
    let tcpId = id(tool0);
    if (tcpAxis) {
      const index = nodes.length;
      nodes.push({ name: 'TCP137', translation: tcpAxis.map(a => a * TOOL_M), extras: { realvirtual: { NodeId: TCP_ID } } });
      (tool0.children ??= []).push(index); tcpId = TCP_ID;
    }
    const root = nodes[json.scenes[json.scene ?? 0].nodes[0]];
    root.extras ??= {}; root.extras.realvirtual ??= {};
    root.extras.realvirtual.RobotIK = {
      Axis: axes.map(node => ({ type: 'ComponentReference', componentType: 'Drive', address: `#${id(node)}` })),
      TCP: { address: `#${tcpId}` }, TcpOrientationSource: 'TcpNode', WristType: 'NonSpherical', ...fields,
    };
  });
}

/**
 * NR iteration budgets of NF2/NF3 (plan-2379, section "NF2/NF3 deterministisch", LOP #352). The plan states NF2/NF3
 * in milliseconds on `coder` (NF2 mean <= 0.5 ms / max <= 2 ms per step, NF3 <= 0.25 ms per sample); the deterministic
 * form bounds the work instead: Newton-Raphson iterations of the one WASM cobot solve per step. Conversion with a
 * deliberately slow 25 us per iteration (measured on coder 2026-11-18: about 5 us per iteration including the JS
 * call): 0.5 ms -> 20, 2 ms -> 80, 0.25 ms -> 10. Measured: PTP adapter 6.6 mean / 9 max, LIN step 4 / 4, path-check
 * sample 3.6 / 5. A solve that loses its warm start runs every seed (up to ~1200 iterations) and fails these bounds.
 */
const NF2_MEAN_ITERATIONS = 20;
const NF2_MAX_ITERATIONS = 80;
const NF3_MAX_ITERATIONS_PER_SAMPLE = 10;

function iterationStats(values: number[]) {
  const total = values.reduce((a, b) => a + b, 0);
  return { samples: values.length, mean: total / values.length, max: Math.max(...values), min: Math.min(...values), total };
}

let raw: ArrayBuffer, poses: Record<string, number[]>, order: string[];
/**
 * Deterministic IK cost: every cobot solve of the registered WASM solver adds one call and the NR iterations it
 * reports (rv_ik_last_iterations, summed over all seeds of that solve). No wall clock (Testregel 3).
 */
const ikCost = { calls: 0, iterations: 0 };
beforeAll(async () => {
  const provider = new WasmIKSolver(); await provider.load(); ikSolverRegistry.register(provider);
  const solveCobot = provider.solveCobot.bind(provider);
  provider.solveCobot = (...args: Parameters<WasmIKSolver['solveCobot']>) => {
    const solutions = solveCobot(...args);
    ikCost.calls++; ikCost.iterations += provider.lastIterations();
    return solutions;
  };
  expect(ikSolverRegistry.tier).toBe('pro');
  expect(ikSolverRegistry.canSolveCobot).toBe(true);
  const glb = await fetch(GLB); expect(glb.ok).toBe(true);
  expect(glb.headers.get('content-type') ?? '').not.toContain('html'); raw = await glb.arrayBuffer();
  const response = await fetch(POSES); expect(response.ok).toBe(true);
  const data = await response.json(); poses = data.poses; order = data.order;
  expect(order).toHaveLength(27);
  expect(new Set(order).size).toBe(27);
  expect(Object.keys(poses).sort()).toEqual([...order].sort());
  for (const name of order) {
    expect(poses[name], name).toHaveLength(6);
    expect(poses[name].every(Number.isFinite), name).toBe(true);
  }
}, 120_000);

beforeEach(() => { ikSolverRegistry.resetLiveSolveClaims(); });

afterAll(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });

async function loadWith(data: ArrayBuffer) {
  ikSolverRegistry.resetLiveSolveClaims();
  const loaded = await loadBakedGLB(GLB, new Scene(), { data: data.slice(0) });
  const robots = loaded.registry.getAll<RVRobotIK>('RobotIK'); expect(robots).toHaveLength(1);
  const drives = loaded.registry.getAll<RVDrive>('Drive').map(entry => entry.instance);
  return { loaded, robot: robots[0].instance, drives };
}

/** Preserve the spike's measured flange axis, 137 mm TCP and OPW calibration. */
async function buildRig() {
  const first = await loadWith(withRig(raw, null));
  const derivation = deriveSerialAxisChain(first.robot.node, first.drives, parentOfForRegistry(first.loaded.registry));
  expect(derivation.failure).toBeNull();
  expect(chainFromDerivation(first.robot.node, derivation)).toBeTruthy();
  expect(applyAnglesToDrives(first.robot, poses.Home)).toBe(true);
  const flange = first.robot.getTcpNode()!; refreshWorldMatrix(flange);
  const rotation = new Quaternion(); flange.matrixWorld.decompose(new Vector3(), rotation, new Vector3());
  let best: number[] = [0, 0, 1], bestDot = -2;
  for (const axis of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const downDot = -new Vector3(...axis).applyQuaternion(rotation).y;
    if (downDot > bestDot) { bestDot = downDot; best = axis; }
  }
  const measured = await loadWith(withRig(raw, best));
  const derived = deriveSerialAxisChain(measured.robot.node, measured.drives, parentOfForRegistry(measured.loaded.registry));
  expect(derived.failure).toBeNull();
  const measuredChain = chainFromDerivation(measured.robot.node, derived)!;
  expect(measureWristType(chainGeometry(measuredChain)).wristType).toBe('NonSpherical');
  const estimate = estimateOpwFromChain(measuredChain);
  const rig = await loadWith(withRig(raw, best, {
    ElbowInUnityX: estimate.params.elbowInUnityX, a1: estimate.params.a1, a2: estimate.params.a2, b: estimate.params.b,
    c1: estimate.params.c1, c2: estimate.params.c2, c3: estimate.params.c3, c4: estimate.params.c4,
    ToolOffset: { x: estimate.toolOffset[0], y: estimate.toolOffset[1], z: estimate.toolOffset[2] },
  }));
  expect(rig.robot.WristType).toBe('NonSpherical');
  const chain = rig.robot.getJointChain()!; expect(chain).toBeTruthy();
  // The 6R Cobot chain has no axisKind; isSerialChain identifies the SCARA chain.
  expect(isSerialChain(chain)).toBe(false);
  expect(rig.robot.getAxisDrives()).toHaveLength(6);
  expect(linAvailable(rig.robot, 6)).toBe(true);
  expect(ikSolverRegistry.claimLiveSolve(rig.robot.node.uuid)).toBe(true);
  return { ...rig, chain };
}

function expectPose(chain: JointChainParams, robot: RVRobotIK, solution: number[], target: RobotPose, tolerance: number, label: string) {
  const actual = chainFk(chain, solution).tcp;
  expect(positionErrorMm(actual.pos, target.pos, robot.node.matrixWorld.elements), `${label}: mm`).toBeLessThan(tolerance);
  expect(orientationErrorDeg(actual.quat, target.quat), `${label}: degrees`).toBeLessThan(tolerance);
}

describe('PLC motion pose contract with the real pro solver', () => {
  it('converts mm and XYZ degrees to the chain frame and back without a frame change', () => {
    const pose: MotionPose = [123, -456, 789, 23, -37, 61];
    const chain = poseToChain(pose);
    expect(chain.pos).toEqual([0.123, -0.456, 0.789]);
    const expected = new Quaternion().setFromEuler(new Euler(23 * D2R, -37 * D2R, 61 * D2R, 'XYZ'));
    expect(orientationErrorDeg(chain.quat, expected.toArray())).toBeLessThan(0.00001);
    chainToPose(chain.pos, chain.quat).forEach((value, i) => expect(value).toBeCloseTo(pose[i], 9));
  });

  it('solves all 27 packing poses FK -> IK -> FK and preserves the seeded configuration', async () => {
    const { robot, chain } = await buildRig();
    let previous = poses[order[0]];
    for (const name of order) {
      const angles = poses[name], target = chainFk(chain, angles).tcp;
      for (const [label, seed] of [['self', angles], ['previous', previous]] as const) {
        const solution = linSolveStep(robot, [...target.pos], [...target.quat], [...seed], new Float64Array(6), {});
        expect(solution, `${name}/${label}`).not.toBeNull();
        expectPose(chain, robot, solution!, target, 0.1, `${name}/${label}`);
        // An exact pose seed must retain the original joint configuration.
        if (label === 'self') expect(linMaxJump(solution!, angles), name).toBeLessThan(0.1);
      }
      previous = angles;
    }
  }, 120_000);

  it('solves a 300 mm straight line at all 31 samples with continuous joint angles', async () => {
    const { robot, chain } = await buildRig();
    const position = (name: string) => new Vector3(...chainFk(chain, poses[name]).tcp.pos);
    let pair: [string, string] | undefined, nearest = Infinity;
    for (const a of order) for (const b of order) {
      const distance = position(a).distanceTo(position(b)) * 1000;
      if (distance >= 300 && distance < nearest) { nearest = distance; pair = [a, b]; }
    }
    expect(pair).toBeDefined();
    const start = chainFk(chain, poses[pair![0]]).tcp;
    const direction = position(pair![1]).sub(position(pair![0])).normalize();
    let seed = [...poses[pair![0]]];
    const warm = new Float64Array(6);
    for (let i = 0; i <= 30; i++) {
      const target: RobotPose = { pos: new Vector3(...start.pos).addScaledVector(direction, i * 0.01).toArray(), quat: [...start.quat] };
      const solution = linSolveStep(robot, target.pos, target.quat, seed, warm, {});
      expect(solution, `line sample ${i} (${i * 10} mm)`).not.toBeNull();
      expectPose(chain, robot, solution!, target, 0.1, `line sample ${i}`);
      // Phase 0 measured 0.82 degrees per 10 mm; 5 degrees leaves numerical margin
      // while catching configuration flips well below the future 30 degree PATH limit.
      if (i > 0) expect(linMaxJump(solution!, seed), `line sample ${i}`).toBeLessThan(5);
      seed = solution!;
    }
  }, 120_000);

  it('hits an Inspector marker below a translated and rotated base using only Euler XYZ', async () => {
    const { robot, chain } = await buildRig();
    robot.node.position.set(1.2, 0.4, -0.7); robot.node.rotation.set(0, 35 * D2R, 0); robot.node.updateMatrixWorld(true);
    const target = [-40, -70, 95, -105, -62, -33], seed = [-30, -60, 85, -95, -70, -20];
    expect(applyAnglesToDrives(robot, target)).toBe(true);
    const tcp = robot.getTcpNode()!; refreshWorldMatrix(tcp);
    const local = new Matrix4().copy(robot.node.matrixWorld).invert().multiply(tcp.matrixWorld);
    const marker = new Object3D(); robot.node.add(marker);
    local.decompose(marker.position, marker.quaternion, marker.scale); marker.updateMatrixWorld(true);
    const inspector: MotionPose = [marker.position.x * 1000, marker.position.y * 1000, marker.position.z * 1000,
      marker.rotation.x / D2R, marker.rotation.y / D2R, marker.rotation.z / D2R];
    expect(marker.rotation.order).toBe('XYZ');
    expect(inspector.slice(3).every(a => Math.abs(a) > 5 && Math.abs(Math.abs(a) - 90) > 5)).toBe(true);
    const chainPose = poseToChain(inspector), fk = chainFk(chain, target).tcp;
    expect(positionErrorMm(chainPose.pos, fk.pos)).toBeLessThan(0.001);
    expect(orientationErrorDeg(chainPose.quat, fk.quat)).toBeLessThan(0.001);
    chainToPose(chainPose.pos, chainPose.quat).forEach((value, i) => expect(value).toBeCloseTo(inspector[i], 9));
    for (const order of ['XYZ', 'ZYX', 'YXZ', 'ZXY', 'XZY', 'YZX'] as const) {
      expect(applyAnglesToDrives(robot, seed)).toBe(true);
      const quat: Quat = order === 'XYZ' ? chainPose.quat : new Quaternion().setFromEuler(
        new Euler(inspector[3] * D2R, inspector[4] * D2R, inspector[5] * D2R, order)).toArray();
      if (order !== 'XYZ') expect(orientationErrorDeg(quat, marker.quaternion.toArray()), order).toBeGreaterThan(1);
      const solution = linSolveStep(robot, chainPose.pos, quat, seed, new Float64Array(6), {});
      if (order !== 'XYZ' && !solution) continue;
      expect(solution, order).not.toBeNull();
      expect(applyAnglesToDrives(robot, solution!)).toBe(true); refreshWorldMatrix(tcp); refreshWorldMatrix(marker);
      const actual = new Quaternion(), expected = new Quaternion();
      tcp.matrixWorld.decompose(new Vector3(), actual, new Vector3());
      marker.matrixWorld.decompose(new Vector3(), expected, new Vector3());
      const errorDeg = orientationErrorDeg(actual.toArray(), expected.toArray());
      if (order === 'XYZ') {
        expect(new Vector3().setFromMatrixPosition(tcp.matrixWorld).distanceTo(
          new Vector3().setFromMatrixPosition(marker.matrixWorld)) * 1000).toBeLessThan(0.001);
        expect(errorDeg).toBeLessThan(0.001);
      } else expect(errorDeg, order).toBeGreaterThan(1);
    }
    const viaWorld = solveRobotToWorldPose(robot, marker.matrixWorld.clone(), seed);
    expect(viaWorld.reachable).toBe(true); expect(viaWorld.angles).not.toBeNull();
    expectPose(chain, robot, viaWorld.angles!, chainPose, 0.001, 'world-pose cross-check');
  }, 120_000);
  it('plan-2379 Phase 2: the PLC kinematics adapter solves every packing pose from its predecessor (NF2 cost)', async () => {
    const { robot, chain, loaded } = await buildRig();
    const kinematics = new RVMotionKinematics(robot, loaded.registry, robotAxisConfiguration(robot, ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'])!);
    const out = new Float64Array(6), pose = [0, 0, 0, 0, 0, 0];
    let previous = poses[order[0]], worst = 0, total = 0, count = 0;
    const stepCalls: number[] = [], stepIterations: number[] = [];
    for (let round = 0; round < 4; round++) for (const name of order) {
      const target = chainFk(chain, poses[name]).tcp;
      chainToPose(target.pos, target.quat, pose);
      const start = performance.now(), calls0 = ikCost.calls, iterations0 = ikCost.iterations;
      expect(kinematics.solve(pose, previous, out), name).toBe(true);
      const elapsed = performance.now() - start;
      if (round > 0) {
        worst = Math.max(worst, elapsed); total += elapsed; count++;
        stepCalls.push(ikCost.calls - calls0); stepIterations.push(ikCost.iterations - iterations0);
      }
      expectPose(chain, robot, [...out], target, 0.1, `adapter ${name}`);
      expect(linMaxJump([...out], poses[name]), name).toBeLessThan(0.1);
      previous = [...out];
    }
    // Milliseconds are LOGGED, not asserted: a wall-clock bound flakes under load (Testregel 3; worst 2.1 ms vs 2 ms
    // on the test machine, 2026-11-16). NF2 is asserted deterministically: one WASM solve per step and its NR
    // iterations bounded (rv_ik_last_iterations, LOP #352).
    const nf2 = iterationStats(stepIterations);
    console.info(`PHASE2-NF2 ${JSON.stringify({ samples: count, meanMs: total / count, maxMs: worst, iterations: nf2 })}`);
    expect(stepCalls.every(c => c === 1), `solver calls per step ${JSON.stringify(stepCalls)}`).toBe(true);
    // The counter is live: an artifact without rv_ik_last_iterations reports 0 and would pass every bound vacuously.
    expect(nf2.min, 'NR iteration counter exported by rv_ik_solver.wasm').toBeGreaterThan(0);
    expect(nf2.mean, 'NF2 mean NR iterations per step').toBeLessThanOrEqual(NF2_MEAN_ITERATIONS);
    expect(nf2.max, 'NF2 max NR iterations per step').toBeLessThanOrEqual(NF2_MAX_ITERATIONS);
    const fk = [0, 0, 0, 0, 0, 0];
    expect(kinematics.forward(poses.Home, fk)).toBe(true);
    const home = chainFk(chain, poses.Home).tcp;
    chainToPose(home.pos, home.quat).forEach((value, i) => expect(fk[i]).toBeCloseTo(value, 9));
  }, 120_000);
  it('plan-2379 Phase 3: LIN IK per step (NF2) and path-check cost per sample and for 2000 samples (NF3)', async () => {
    const { robot, chain, loaded } = await buildRig();
    const kinematics = new RVMotionKinematics(robot, loaded.registry, robotAxisConfiguration(robot, ['J1', 'J2', 'J3', 'J4', 'J5', 'J6'])!);
    const position = (name: string) => new Vector3(...chainFk(chain, poses[name]).tcp.pos);
    let pair: [string, string] | undefined, nearest = Infinity;
    for (const a of order) for (const b of order) {
      const distance = position(a).distanceTo(position(b)) * 1000;
      if (distance >= 300 && distance < nearest) { nearest = distance; pair = [a, b]; }
    }
    const start = chainFk(chain, poses[pair![0]]).tcp;
    const end = { pos: position(pair![0]).add(position(pair![1]).sub(position(pair![0])).normalize().multiplyScalar(0.3)).toArray(), quat: [...start.quat] };
    const segment = new LinearSegment(); segment.plan(start.pos, start.quat, end.pos, end.quat);
    const pos = [0, 0, 0] as [number, number, number], quat = [0, 0, 0, 1] as [number, number, number, number];
    const run = (samples: number) => {
      const seed = new Float64Array(poses[pair![0]]), out = new Float64Array(6), times: number[] = [];
      const calls: number[] = [], iterations: number[] = [];
      for (let i = 1; i <= samples; i++) {
        segment.sample(i / samples, pos, quat);
        const t0 = performance.now(), calls0 = ikCost.calls, iterations0 = ikCost.iterations;
        const ok = kinematics.solveChain(pos, quat, seed, out) && !kinematics.jumped(out, seed);
        times.push(performance.now() - t0);
        calls.push(ikCost.calls - calls0); iterations.push(ikCost.iterations - iterations0);
        expect(ok, `sample ${i}/${samples}`).toBe(true);
        expectPose(chain, robot, [...out], { pos: [...pos], quat: [...quat] }, 0.1, `sample ${i}`);
        seed.set(out);
      }
      expect(calls.every(c => c === 1), `solver calls per sample (${samples})`).toBe(true);
      expect(Math.min(...iterations), `NR iteration counter live (${samples})`).toBeGreaterThan(0);
      return {
        mean: times.reduce((a, b) => a + b, 0) / times.length, max: Math.max(...times), total: times.reduce((a, b) => a + b, 0),
        iterations: iterationStats(iterations),
      };
    };
    run(30); // warm-up
    const perStep = run(300); // 1 mm per step: the runtime IK of a 300 mm line
    const check31 = run(31); // the path check of this line: 10 mm samples
    const check2000 = run(2000); // the sample budget
    // Milliseconds logged only (Testregel 3). NF2 (runtime LIN step, 1 mm) and NF3 (path-check sample, 10 mm, and the
    // 2000-sample budget) are asserted deterministically: one WASM solve per sample, NR iterations bounded (LOP #352).
    console.info(`PHASE3-NF2-NF3 ${JSON.stringify({ lengthMm: segment.distanceMm, perStep, check31, check2000 })}`);
    expect(perStep.iterations.mean, 'NF2 LIN mean NR iterations per step').toBeLessThanOrEqual(NF2_MEAN_ITERATIONS);
    expect(perStep.iterations.max, 'NF2 LIN max NR iterations per step').toBeLessThanOrEqual(NF2_MAX_ITERATIONS);
    for (const [label, check] of [['check31', check31], ['check2000', check2000]] as const)
      expect(check.iterations.max, `NF3 ${label} max NR iterations per sample`).toBeLessThanOrEqual(NF3_MAX_ITERATIONS_PER_SAMPLE);
  }, 120_000);
});

// ─── plan-2379 Phase 3: LIN through the PLC runtime, real IK and real profile core ───
const LIN_CODE = `PROGRAM Main
VAR robot : AXES_GROUP_REF; en : MC_GroupEnable; linA : MC_MoveLinearAbsolute; hlt : MC_GroupHalt; target : ARRAY[0..5] OF LREAL; END_VAR
VAR_EXTERNAL go : BOOL; halt : BOOL; lvel : REAL; hdec : REAL; hjerk : REAL;
t0 : REAL; t1 : REAL; t2 : REAL; t3 : REAL; t4 : REAL; t5 : REAL; END_VAR
target[0] := t0; target[1] := t1; target[2] := t2; target[3] := t3; target[4] := t4; target[5] := t5;
en(AxesGroup := robot, Execute := TRUE);
linA(AxesGroup := robot, Execute := go, Position := target, CoordSystem := 1, Velocity := lvel);
hlt(AxesGroup := robot, Execute := halt, Deceleration := hdec, Jerk := hjerk);
END_PROGRAM`;
const LIN_DT = 1 / 60;

/** The UR10e rig plus a Robot MotionGroup and PLC program in the same registry, real WASM profile core. */
async function plcRobotCell(startAngles: readonly number[]) {
  const { robot, chain, loaded } = await buildRig();
  // 32fd4ae66 (plan-2711 Block A): move the former group joint limits onto the robot drives.
  robot.getAxisDrives().forEach(d => { d.TargetSpeed = 120; d.Acceleration = 600; d.Jerk = 6000; });
  registerMotionComponents(); registerPlcProgramComponent();
  const real = new WasmSmoothMotionProvider(); expect(await real.load(), real.failureDetail).toBe(true);
  const provider = new FakeSmoothMotionProvider(real); smoothMotionRegistry.register(provider);
  let top: Object3D = robot.node; while (top.parent) top = top.parent;
  const registry = loaded.registry, store = loaded.signalStore;
  const context = { registry, signalStore: store, root: top, scene: top, expectSceneReady: true, reapply: new SignalReapplyRegistry() } as unknown as ComponentContext;
  const components: RVComponent[] = [];
  const node = (parent: Object3D, name: string) => {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, `plc-${name.toLowerCase()}`);
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, ''); return n;
  };
  const attach = <T extends RVComponent>(n: Object3D, type: string, component: T) => {
    registry.register(type, NodeRegistry.computeNodePath(n), component); components.push(component); return component;
  };
  const p = node(top, 'Program'); p.userData.realvirtual.PLCProgram = { Code: LIN_CODE, Active: true };
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(top, 'Motion');
  g.userData.realvirtual.MotionGroup = { Program: { type: 'ComponentReference', address: '#plc-program', componentType: 'PLCProgram' },
    Variable: 'robot', Kind: 'Robot', Kinematics: { type: 'ComponentReference', componentType: 'RobotIK', address: registry.getAddressForNode(robot.node) } };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  applySchema(group as unknown as Record<string, unknown>, RVMotionGroup.schema, g.userData.realvirtual.MotionGroup);
  // plan-2727 P2: a Robot group derives its joints from RobotIK (no MotionAxis children, the legacy form is a
  // deploy error); a derived joint starts at its drive's current position.
  expect(applyAnglesToDrives(robot, [...startAngles])).toBe(true);
  for (const [name, value] of Object.entries({ go: false, halt: false, lvel: 0, hdec: 0, hjerk: 0, t0: 0, t1: 0, t2: 0, t3: 0, t4: 0, t5: 0 })) {
    store.register(name, `Cell/${name}`, value, typeof value === 'boolean' ? 'PLCInputBool' : 'PLCInputFloat');
  }
  program.init(context); group.init(context); group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); runtime.setMotionScene(top, registry);
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  expect((await runner.deploy(LIN_CODE)).filter(d => d.severity === 'error')).toEqual([]);
  const kernel = () => runtime.motionKernel(path, 'robot') as RVMotionKernel;
  // The commanded joint set-points live in the kernel's internal set-point channel of the derived axes.
  const joints = () => { const k = kernel(); return k.axes.map(axis => k.setpointChannel.get(axis.setpoint)!); };
  const step = (count = 1) => { for (let n = 0; n < count; n++) { runner.step(); runtime.stepMotion(LIN_DT); expect(runner.lastError).toBeNull(); } };
  const output = (instance: string, port: string) => runner.watch().get(`${instance}.${port}`);
  const tcp = (angles = joints()) => { const fk = chainFk(chain, angles).tcp; return { pos: new Vector3(...fk.pos), quat: new Quaternion(...fk.quat) }; };
  const dispose = () => { runtime.dispose(); components.reverse().forEach(c => c.dispose?.()); smoothMotionRegistry.reset(); resetSlotAuthority(); resetProblemsForTests(); };
  step(3); expect(output('en', 'Done')).toBe(true);
  return { robot, chain, store, runtime, runner, provider, joints, step, output, tcp, dispose, kernel };
}
type PlcRobotCell = Awaited<ReturnType<typeof plcRobotCell>>;
const offLine = (p: Vector3, a: Vector3, b: Vector3) => {
  const ab = b.clone().sub(a), t = p.clone().sub(a).dot(ab) / ab.lengthSq();
  return p.distanceTo(a.clone().addScaledVector(ab, t)) * 1000;
};
const go = (c: PlcRobotCell, pos: Vector3, quat: Quaternion, lvel = 0) => {
  const pose = chainToPose(pos.toArray(), quat.toArray());
  c.store.setMany({ ...Object.fromEntries(pose.map((v, i) => [`t${i}`, v])), lvel, go: true });
};

describe('PLC robot LIN through the runtime with the real IK solver and the real profile core', () => {
  /** A 300 mm line from a packing pose, as in the Phase 0 / NF3 measurement. */
  const line = (lengthMm = 300, table = poses) => {
    let pair: [string, string] | undefined, nearest = Infinity;
    for (const a of order) for (const b of order) {
      const d = poseDistance(a, b, table);
      if (d >= 300 && d < nearest) { nearest = d; pair = [a, b]; }
    }
    return { start: table[pair![0]], direction: pair!, lengthMm };
  };
  let chainForDistance: JointChainParams | null = null;
  const poseDistance = (a: string, b: string, table = poses) => new Vector3(...chainFk(chainForDistance!, table[a]).tcp.pos)
    .distanceTo(new Vector3(...chainFk(chainForDistance!, table[b]).tcp.pos)) * 1000;

  it('NF5 end to end: the TCP stays within 0.1 mm of the line and reaches the target pose', async () => {
    const rig = await buildRig(); chainForDistance = rig.chain;
    const l = line();
    const c = await plcRobotCell(l.start);
    try {
      const start = c.tcp(), b = new Vector3(...chainFk(c.chain, poses[l.direction[1]]).tcp.pos);
      const end = start.pos.clone().add(b.sub(start.pos).normalize().multiplyScalar(0.3));
      go(c, end, start.quat, 250);
      let worst = 0;
      for (let n = 0; n < 1200 && c.output('linA', 'Done') !== true; n++) {
        c.step(); expect(c.output('linA', 'Error'), `ErrorID ${c.output('linA', 'ErrorID')}`).toBe(false);
        worst = Math.max(worst, offLine(c.tcp().pos, start.pos, end));
      }
      expect(c.output('linA', 'Done')).toBe(true); expect(worst).toBeLessThanOrEqual(0.1);
      expect(c.tcp().pos.distanceTo(end) * 1000).toBeLessThan(0.1);
      expect(c.tcp().quat.angleTo(start.quat) * 180 / Math.PI).toBeLessThan(0.1);
      console.info(`PHASE3-NF5-RUNTIME ${JSON.stringify({ worstOffLineMm: worst })}`);
    } finally { c.dispose(); }
  }, 120_000);

  it('Halt with the real core: positive braking distance on the line, GroupMoving while braking, mapped deceleration and jerk', async () => {
    const rig = await buildRig(); chainForDistance = rig.chain;
    // This regression pins when the weak Halt must be raised to line caps. Its measured
    // path stays on pre-561 poses; active-grid IK and LIN checks above use the current table.
    const frozen: Record<string, number[]> = pre561.poses;
    const l = line(300, frozen);
    // plan-2422 Punkt 5 / G5-R2 (S4, LOP #505, decision row 25.11.2026): a Halt whose stop does not fit before
    // the line end plus its certified margin is raised to the line caps and ends on the line. The mapping cases
    // therefore use a Halt that fits; 'translation-weak' keeps the old weak Halt and asserts the raised stop.
    const cases = [
      { label: 'translation', delta: 0.3, turn: 0, k: 1, unit: 'mm', hdec: 4000, hjerk: 60000, raised: false },
      { label: 'translation-weak', delta: 0.3, turn: 0, k: 1, unit: 'mm', hdec: 1000, hjerk: 20000, raised: true },
      { label: 'combined', delta: 0.05, turn: 30, k: 180 * 50 / (500 * 30), unit: 'mm', hdec: 1000, hjerk: 20000, raised: false },
      { label: 'rotation', delta: 0, turn: 20, k: 180 / 500, unit: 'deg', hdec: 1000, hjerk: 20000, raised: false },
    ];
    for (const kase of cases) {
      const c = await plcRobotCell(l.start);
      try {
        const start = c.tcp(), b = new Vector3(...chainFk(c.chain, frozen[l.direction[1]]).tcp.pos);
        const end = start.pos.clone().add(b.sub(start.pos).normalize().multiplyScalar(kase.delta));
        const quat = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), kase.turn * Math.PI / 180).multiply(start.quat);
        go(c, end, quat, 500);
        c.step(5);
        expect(c.output('linA', 'Active'), kase.label).toBe(true);
        const atHalt = c.tcp();
        // The line's own (joint-capped, plan-2422 2B.1) limits, as configured for the running LIN.
        const [, capDec, capJerk] = c.provider.opsOf('configure').at(-1)!.args;
        c.store.setMany({ hdec: kase.hdec, hjerk: kase.hjerk, halt: true }); c.runner.step();
        expect(c.kernel().state, kase.label).toBe('GroupMoving');
        const [, decel, jerk] = c.provider.opsOf('configure').at(-1)!.args;
        if (kase.raised) {
          // Raised to exactly the move's line caps, never beyond (Punkt 5).
          expect(kase.hdec * kase.k, kase.label).toBeLessThan(capDec);
          expect(decel, kase.label).toBeCloseTo(capDec, 6);
          expect(jerk, kase.label).toBeCloseTo(capJerk, 6);
        } else {
          // Mapped request, bounded from above by the line caps (Punkt 5, row 24.11.2026).
          expect(decel, kase.label).toBeCloseTo(Math.min(kase.hdec * kase.k, capDec), 6);
          expect(jerk, kase.label).toBeCloseTo(Math.min(kase.hjerk * kase.k, capJerk), 6);
        }
        c.runtime.stepMotion(LIN_DT);
        let worst = 0;
        for (let n = 0; n < 600 && c.output('hlt', 'Done') !== true; n++) {
          c.step();
          if (!c.kernel().atStandstill) expect(c.kernel().state, kase.label).toBe('GroupMoving');
          if (kase.delta > 0) worst = Math.max(worst, offLine(c.tcp().pos, start.pos, end));
        }
        expect(c.output('hlt', 'Done'), kase.label).toBe(true); expect(c.kernel().state).toBe('GroupStandby');
        const braked = c.tcp();
        // The real core needs a positive braking distance (or angle) after the Halt request.
        if (kase.delta > 0) expect(braked.pos.distanceTo(atHalt.pos) * 1000, kase.label).toBeGreaterThan(0.5);
        else expect(braked.quat.angleTo(atHalt.quat) * 180 / Math.PI, kase.label).toBeGreaterThan(0.05);
        expect(worst, kase.label).toBeLessThanOrEqual(0.1);
        if (kase.delta > 0) {
          // The stop ends before the line end plus the largest margin (min(50 mm, L/4)), never far behind it.
          const ab = end.clone().sub(start.pos), along = braked.pos.clone().sub(start.pos).dot(ab) / ab.length() * 1000;
          expect(along, kase.label).toBeLessThanOrEqual(ab.length() * 1000 + Math.min(50, 0.25 * ab.length() * 1000) + 1e-6);
        }
      } finally { c.dispose(); }
    }
  }, 240_000);

  it('Aborting with the real core: the new path check starts from the joints after the braking distance', async () => {
    const rig = await buildRig(); chainForDistance = rig.chain;
    const l = line();
    const c = await plcRobotCell(l.start);
    try {
      const start = c.tcp(), b = new Vector3(...chainFk(c.chain, poses[l.direction[1]]).tcp.pos);
      const end = start.pos.clone().add(b.sub(start.pos).normalize().multiplyScalar(0.3));
      go(c, end, start.quat, 400); c.step(15);
      const kinematics = (c.kernel() as unknown as { kinematics: RVMotionKinematics }).kinematics;
      const seeds: { step: number; seed: number[] }[] = []; let stepIndex = 0;
      const solveChain = kinematics.solveChain.bind(kinematics);
      kinematics.solveChain = (pos, quat, seed, out) => { seeds.push({ step: stepIndex, seed: Array.from(seed) }); return solveChain(pos, quat, seed, out); };
      const atAbort = c.joints();
      stepIndex++; c.store.set('go', false); c.step();
      stepIndex++; go(c, start.pos, start.quat, 400); c.step(); // Aborting: brake, then the line back to the start
      // The activation step: the check is seeded with the set-point this very step ended on (the braked point).
      let activeStep = -1, brakedJoints: number[] = [];
      for (let n = 0; n < 900 && c.output('linA', 'Done') !== true; n++) {
        c.runner.step(); stepIndex++;
        c.runtime.stepMotion(LIN_DT);
        const after = c.joints();
        // Set-point signals are single precision; the kernel seeds in double precision.
        if (activeStep < 0 && seeds.some(s => s.step === stepIndex && s.seed.every((v, i) => Math.abs(v - after[i]) < 1e-3))) { activeStep = stepIndex; brakedJoints = after; }
      }
      expect(c.output('linA', 'Done')).toBe(true);
      expect(activeStep).toBeGreaterThan(0);
      // The check's first seed is the braked set-point, which lies beyond the point of the abort request.
      // In the activation step: the last braking IK (seeded with the previous set-point), then the
      // path check whose first sample is seeded with the braked set-point.
      const inStep = seeds.filter(s => s.step === activeStep);
      expect(inStep.length).toBeGreaterThan(2);
      inStep[1].seed.forEach((v, i) => expect(v).toBeCloseTo(brakedJoints[i], 3));
      expect(c.tcp(brakedJoints).pos.distanceTo(c.tcp(atAbort).pos) * 1000).toBeGreaterThan(0.5);
      expect(c.tcp().pos.distanceTo(start.pos) * 1000).toBeLessThan(0.1);
    } finally { c.dispose(); }
  }, 120_000);
});


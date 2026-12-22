// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NodeIO, type Node as GltfNode } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { RVDrive } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { chainFk, positionErrorMm, orientationErrorDeg, type Vec3, type Quat } from '../src/core/engine/rv-robot-fk';
import { ikSolverRegistry, solvePieperForRobot, targetPoseInBase } from '../src/core/engine/rv-ik-solver';
import { mirrorPositionGltfUnity, mirrorQuaternionGltfUnity } from '../src/core/engine/rv-coordinate-utils';

const fixture = resolve('../realvirtual-WebViewer-Private~/projects/Development/models/DemoRobotIK.glb');
const wasm = resolve('../realvirtual-WebViewer-Private~/src/ik-solver/rv_ik_solver.wasm');

/** Read authoring transforms only; this is no alternative viewer/bake loader. */
async function authoringRobot(name: string) {
  const doc = await new NodeIO().registerExtensions(ALL_EXTENSIONS).read(fixture);
  const source = doc.getRoot().listNodes().find(n => n.getName() === name)!;
  const root = new Object3D();
  const byPath = new Map<string, Object3D>();
  function read(n: GltfNode, parent: Object3D, prefix = '') {
    const node = new Object3D(); node.name = n.getName();
    node.position.fromArray(n.getTranslation()); node.quaternion.fromArray(n.getRotation()).normalize(); node.scale.fromArray(n.getScale());
    node.userData = structuredClone(n.getExtras());
    setNodeId(node, `probe-${byPath.size}`);
    parent.add(node);
    const path = prefix ? `${prefix}/${node.name}` : node.name;
    byPath.set(path, node);
    n.listChildren().forEach(child => read(child, node, path));
    return node;
  }
  const node = read(source, root);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  for (const [path, child] of byPath) registry.registerNode(path, child);
  for (const [path, child] of byPath) {
    const raw = child.userData.realvirtual?.Drive;
    if (!raw) continue;
    const drive = Object.assign(new RVDrive(child), raw);
    drive.initDrive(); registry.register('Drive', path, drive);
  }
  const raw = node.userData.realvirtual.RobotIK;
  // Authoring probe trees have no decode migration record; use exact authored
  // paths to construct the same references, never a suffix/name guess.
  raw.Axis = raw.Axis.map((ref: { path: string }) => ({ type: 'ComponentReference', componentType: 'Drive', address: registry.getAddressForNode(byPath.get(ref.path)!)! }));
  raw.TCP = { address: registry.getAddressForNode(byPath.get(raw.TCP)!)! };
  const robot: RVRobotIK = Object.assign(new RVRobotIK(node), raw);
  robot.init({ registry, root, expectSceneReady: true } as ComponentContext);
  root.updateWorldMatrix(true, true);
  return { root, robot, targets: [...byPath.values()].filter(n => n.userData.realvirtual?.IKTarget?.AxisPos?.length === 6) };
}

describe.skipIf(!existsSync(fixture) || !existsSync(wasm))('real drive / solver command convention', () => {
  let provider: WasmIKSolver;
  beforeAll(async () => {
    const bytes = Uint8Array.from(readFileSync(wasm)).buffer;
    vi.stubGlobal('fetch', async () => new Response(bytes));
    provider = new WasmIKSolver(); await provider.load();
    ikSolverRegistry.register(provider);
  });
  afterAll(() => { ikSolverRegistry.register(null); vi.unstubAllGlobals(); });

  it.each([false, true])('Flange matches the Unity ABI at arbitrary rotations (drive offsets: %s)', async offset => {
    const { robot } = await authoringRobot('IRB2400-10');
    const axes = robot.getAxisDrives();
    if (offset) axes.forEach((d, i) => { d.Offset = [15, -12, 23, 31, -17, 42][i]; });
    robot.reapplyConfig();
    const chain = robot.getPieperJointChain()!, params = robot.getOpwParams()!;
    const seed = [20, -25, 30, 10, 35, -20];
    const target = chainFk(chain, seed).tcp;
    const pu: Vec3 = [...target.pos], qu: Quat = [...target.quat];
    mirrorPositionGltfUnity(pu); mirrorQuaternionGltfUnity(qu);
    const unityPhysical = provider.solvePieper(params, pu, qu);
    const unityCommands = unityPhysical.map(s => ({ reachable: s.reachable, angles: s.angles.map((a, i) => a - axes[i].Offset) }));
    const expected = ikSolverRegistry.selectClosest(unityCommands, seed, axes)!;
    const adapted = ikSolverRegistry.selectClosest(solvePieperForRobot(robot, target.pos, target.quat)!, seed, axes)!;
    expect(expected).not.toBeNull(); expect(adapted).not.toBeNull();
    const deltas = adapted.map((a, i) => Math.abs(((a - expected[i] + 540) % 360) - 180));
    expect(Math.max(...deltas)).toBeLessThan(.002);
  });

  it.each(['IRB2400-10', 'FanucCRX-10iA_L'])('%s: nonzero offsets solve against actual RVDrive node transforms', async name => {
    const { root, robot } = await authoringRobot(name);
    const axes = robot.getAxisDrives(); expect(axes).toHaveLength(6);
    robot.node.userData.realvirtual.RobotIK.TcpOrientationSource = 'TcpNode';
    axes.forEach((drive, i) => { drive.Offset = [15, -12, 23, 31, -17, 42][i]; });
    robot.reapplyConfig();
    const seed = [20, -25, 30, 10, 35, -20];
    const apply = (angles: readonly number[]) => {
      axes.forEach((drive, i) => { drive.currentPosition = angles[i]; drive.applyToNode(); });
      root.updateWorldMatrix(true, true);
    };
    apply(seed);
    const chain = robot.WristType === 'Spherical' ? robot.getPieperJointChain()! : robot.getJointChain()!;
    const tcp = robot.getTcpNode()!;
    const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
    const frame = chainFk(chain, seed);
    const actual = new Matrix4().copy(robot.node.matrixWorld).invert().multiply(tcp.matrixWorld);
    const p = new Vector3(), q = new Quaternion(), s = new Vector3(); actual.decompose(p, q, s);
    expect(positionErrorMm(frame.tcp.pos, p.toArray())).toBeLessThan(.01);
    expect(orientationErrorDeg(frame.tcp.quat, q.normalize().toArray())).toBeLessThan(.01);
    pos.splice(0, 3, ...frame.tcp.pos); quat.splice(0, 4, ...frame.tcp.quat);
    const slots = robot.WristType === 'Spherical' ? solvePieperForRobot(robot, pos, quat)
      : ikSolverRegistry.solveCobot(chain, pos, quat, { warmStart: new Float64Array(seed), opw: robot.getOpwParams()!, nrTolerance: 1e-8, nrOrientationTolerance: 1e-6 });
    const solution = ikSolverRegistry.selectClosest(slots!, seed, axes);
    expect(solution).not.toBeNull(); apply(solution!);
    const flange = axes[5].node;
    targetPoseInBase(robot.node.matrixWorld, flange.matrixWorld, pos, quat, 'chain');
    new Quaternion().fromArray(quat).normalize().toArray(quat);
    expect(positionErrorMm(pos, frame.flange.pos)).toBeLessThan(.01);
    expect(orientationErrorDeg(quat, frame.flange.quat)).toBeLessThan(.01);
  });

  it('all 18 Unity targets: 13 IRB Flange targets and five unchanged Cobot targets', async () => {
    let count = 0, irbCount = 0, maxJointDeg = 0, maxA6Deg = 0, maxMm = 0, maxDeg = 0;
    let irbMaxA6Deg = 0, maxUnityDeg = 0;
    for (const name of ['IRB2400-10', 'FanucCRX-10iA_L']) {
      const { robot, targets } = await authoringRobot(name);
      const spherical = robot.WristType === 'Spherical';
      expect(robot.TcpOrientationSource).toBe('Flange'); // field absent in Unity
      const axes = robot.getAxisDrives(), chain = spherical ? robot.getPieperJointChain()! : robot.getJointChain()!;
      const params = robot.getOpwParams()!;
      if (spherical) {
        expect(targets).toHaveLength(13);
        const adapter = robot.getOpwAdapter()!;
        for (const key of ['a1', 'a2', 'b', 'c1', 'c2', 'c3', 'c4'] as const) expect(adapter.params[key]).toBeCloseTo(params[key], 6);
      } else expect(targets).toHaveLength(5);
      for (const target of targets) {
        const seed: number[] = target.userData.realvirtual.IKTarget.AxisPos;
        // Unity reads position/rotation, never the target's own mirrored scale.
        // In particular Target0 carries a Z mirror; the authored quaternion
        // is available here, so no ambiguous matrix decomposition is needed.
        const world = new Matrix4().compose(target.position, target.quaternion, new Vector3(1, 1, 1));
        if (target.parent) world.premultiply(target.parent.matrixWorld);
        const p: Vec3 = [0, 0, 0], q: Quat = [0, 0, 0, 1];
        targetPoseInBase(robot.node.matrixWorld, world, p, q, 'chain');
        const slots = spherical ? solvePieperForRobot(robot, p, q)!
          : ikSolverRegistry.solveCobot(chain, p, q, { opw: params, warmStart: new Float64Array(seed), nrTolerance: 1e-8, nrOrientationTolerance: 1e-6 })!;
        const angles = ikSolverRegistry.selectClosest(slots, seed, axes);
        expect(angles, `${name}/${target.name}`).not.toBeNull();
        const delta = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
        const worst = Math.max(...angles!.map((a, i) => delta(a, seed[i])));
        maxJointDeg = Math.max(maxJointDeg, worst);
        maxA6Deg = Math.max(maxA6Deg, delta(angles![5], seed[5]));
        // Baked Unity angles differ by up to 0.768 deg at Path2/Target3.
        // Check the actual pose and the Unity ABI independently below.
        expect(worst, `${name}/${target.name}: baked Unity joint angles`).toBeLessThan(.8);
        expect(delta(angles![5], seed[5]), `${name}/${target.name}: A6`).toBeLessThan(.002);
        const actual = chainFk(chain, angles!).tcp;
        const mm = positionErrorMm(actual.pos, p), deg = orientationErrorDeg(actual.quat, q);
        maxMm = Math.max(maxMm, mm); maxDeg = Math.max(maxDeg, deg);
        expect(mm, `${name}/${target.name}: FK position`).toBeLessThan(.01);
        expect(deg, `${name}/${target.name}: FK orientation`).toBeLessThan(.01);
        if (spherical) {
          // Compare the Unity ABI with the original geometry, ToolOffset and ElbowInUnityX.
          const pu: Vec3 = [...p], qu: Quat = [...q];
          mirrorPositionGltfUnity(pu); mirrorQuaternionGltfUnity(qu);
          const unity = ikSolverRegistry.selectClosest(provider.solvePieper(params, pu, qu), seed, axes)!;
          expect(unity).not.toBeNull();
          const unityDelta = Math.max(...angles!.map((a, i) => delta(a, unity[i])));
          maxUnityDeg = Math.max(maxUnityDeg, unityDelta);
          expect(unityDelta).toBeLessThan(.002);
          irbMaxA6Deg = Math.max(irbMaxA6Deg, delta(angles![5], seed[5]));
          expect(angles![4]).toBeGreaterThanOrEqual(axes[4].LowerLimit);
          expect(angles![4]).toBeLessThanOrEqual(axes[4].UpperLimit);
          irbCount++;
        }
        count++;
      }
    }
    console.info('Unity target regression', { count, irbCount, maxJointDeg, maxA6Deg, irbMaxA6Deg, maxUnityDeg, maxMm, maxDeg });
    expect(count).toBe(18); expect(irbCount).toBe(13);
  });

  it('the Flange FK guard rejects a reachable core slot with an orientation error', async () => {
    const { robot } = await authoringRobot('IRB2400-10');
    const pose = chainFk(robot.getPieperJointChain()!, [20, -25, 30, 10, 35, -20]).tcp;
    let reachableBeforeGuard = 0;
    ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, version: provider.version,
      solvePieper(params, pos, quat) {
        const slots = provider.solvePieper(params, pos, quat);
        reachableBeforeGuard = slots.filter(s => s.reachable).length;
        for (const s of slots) s.angles[5] += 1;
        return slots;
      },
    });
    try {
      const slots = solvePieperForRobot(robot, pose.pos, pose.quat)!;
      expect(reachableBeforeGuard).toBeGreaterThan(0);
      expect(slots.every(s => !s.reachable)).toBe(true);
    } finally { ikSolverRegistry.register(provider); }
  });
});

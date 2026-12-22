// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { robotTree } from './helpers/robot-placement-fixture';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVDrive } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-rig';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { deriveOpwAdapter, unityFlangeChain } from '../src/core/engine/rv-opw-adapter';
import { ikSolverRegistry, preparePieperRobot, solveChainForRobot, solvePieperForRobot, type OpwParams } from '../src/core/engine/rv-ik-solver';
import { solveExternalForRobot } from '../src/core/engine/rv-ik-external-solve';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';
import { linCapable, linSolveStep } from '../src/core/engine/rv-ik-path';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';

/** Preserve signed zero and every mantissa bit, including inside typed solver buffers. */
function bits(value: unknown): unknown {
  if (typeof value === 'number') return Array.from(new Uint8Array(Float64Array.of(value).buffer));
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value as ArrayLike<unknown>, bits);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bits(v)]));
  return value;
}
afterEach(() => { vi.restoreAllMocks(); setRobotToolTcpProvider(null); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });

describe('plan-2439 P2b: no-tool bit identity of all six-axis solver routes', () => {
  for (const source of ['Flange', 'TcpNode'] as const) for (const wrist of ['Spherical', 'NonSpherical'] as const) {
    for (const fallback of ['none', 'adapter']) it(`${source}/${wrist}/fallback=${fallback}: original formulas, Pieper/Cobot, FK/prediction, LIN, authoring and external`, () => {
      const tree = robotTree(true), registry = new NodeRegistry();
      Object.assign(tree.userData.realvirtual.RobotIK, { WristType: wrist, TcpOrientationSource: source,
        ToolOffset: { x: .12, y: -.03, z: .07 } });
      registry.registerDocument(tree);
      const drives: RVDrive[] = [];
      tree.traverse(node => {
        registry.registerNode(NodeRegistry.computeNodePath(node), node);
        const raw = node.userData.realvirtual?.Drive;
        if (!raw) return;
        const drive = new RVDrive(node); Object.assign(drive, raw); drive.initDrive();
        registry.register('Drive', NodeRegistry.computeNodePath(node), drive); drives.push(drive);
      });
      const robot = new RVRobotIK(tree); robot.reapplyConfig();
      registry.register('RobotIK', NodeRegistry.computeNodePath(tree), robot);
      robot.init({ registry, root: tree, expectSceneReady: true } as unknown as ComponentContext);
      tree.updateWorldMatrix(true, true);
      if (fallback === 'adapter') vi.spyOn(robot, 'getOpwAdapter').mockReturnValue(null);
      try {
        const q = [32, -48, 61, -93, 54, 90];
        const originalOpw: OpwParams = { a1: .1, a2: -.135, b: 0, c1: .615, c2: .705, c3: .755, c4: .085,
          elbowInUnityX: false, toolOffset: [.12, -.03, .07] };
        const physical = chainFromAxisDrives(robot.node, robot.getAxisDrives(), robot.getTcpNode(), drives)!;
        const originalAdapter = deriveOpwAdapter(physical, source === 'Flange' ? robot.getAxisDrives().map(d => d.Offset) : undefined);
        if ('rejected' in originalAdapter) throw new Error(originalAdapter.rejected);
        const originalPieper = source === 'TcpNode' ? physical : unityFlangeChain(physical, [.12, -.03, .07], fallback === 'adapter' ? null : originalAdapter, originalOpw, robot.getAxisDrives().map(d => d.Offset));
        expect(bits(robot.getOpwParams())).toEqual(bits(originalOpw));
        expect(bits(robot.getOpwAdapter())).toEqual(bits(fallback === 'adapter' ? null : originalAdapter));
        expect(bits(robot.getJointChain())).toEqual(bits(physical));
        expect(bits(robot.getPieperJointChain())).toEqual(bits(originalPieper));
        const calls: unknown[] = [];
        const coreAngles = () => {
          const prep = preparePieperRobot(robot)!;
          return q.map((v, i) => prep.measured ? prep.adapter!.sign[i] * (v - prep.adapter!.offsetDeg[i]) : v + robot.getAxisDrives()[i].Offset);
        };
        ikSolverRegistry.register({ tier: 'pro', version: 3, maxRobots: Infinity, canBlend: true,
          solvePieper: (...args) => { calls.push(bits(args)); return [{ reachable: true, angles: coreAngles() }]; },
          solveCobot: (...args) => { calls.push(bits(args)); return [{ reachable: true, angles: [...q] }]; },
          solveExternal: request => {
            calls.push(bits(request));
            return { status: 'Ok', externalAxisMm: 0, cost: 0, probes: 1, closedForm: false,
              solutions: [{ reachable: true, angles: wrist === 'Spherical' ? coreAngles() : [...q] }] };
          },
        });
        expect(preparePieperRobot(robot)!.measured).toBe(fallback === 'none');
        const capture = () => {
          calls.length = 0;
          const effective = wrist === 'Spherical' ? robot.getPieperJointChain()! : robot.getJointChain()!;
          const tcp = chainFk(effective, q).tcp;
          const target = new Matrix4().compose(new Vector3(...tcp.pos), new Quaternion(...tcp.quat), new Vector3(1, 1, 1)).premultiply(robot.node.matrixWorld);
          const authored = solveRobotToWorldPose(robot, target, q);
          expect(authored.reachable).toBe(true);
          const lin = linSolveStep(robot, tcp.pos, tcp.quat, q, new Float64Array(6), {});
          expect(linCapable(robot, 6)).toBe(true); expect(lin).not.toBeNull();
          const external = solveExternalForRobot(robot, tcp.pos, tcp.quat,
            { mode: 'Fixed', valueMm: 0, lowerMm: -1000, upperMm: 1000, direction: [1, 0, 0], reference: q });
          expect(external?.status).toBe('Ok');
          const pieperTarget = chainFk(robot.getPieperJointChain()!, q).tcp;
          const pieper = solvePieperForRobot(robot, pieperTarget.pos, pieperTarget.quat);
          expect(pieper?.some(s => s.reachable)).toBe(true);
          return bits({ authored, lin, external, pieper, calls: [...calls],
            physical: chainFk(robot.getJointChain()!, q), prediction: chainFk(effective, q), opw: robot.getOpwParams() });
        };
        const before = capture();
        const inactivePort = { node: null, changed: false };
        setRobotToolTcpProvider(() => inactivePort); robot.invalidateKinematics();
        expect(capture()).toEqual(before);
        setRobotToolTcpProvider(null); robot.invalidateKinematics();
        expect(capture()).toEqual(before);
      } finally { robot.dispose(); registry.clear(); }
    });
  }
});

describe('plan-2439 P2b: no-tool serial solver bit identity', () => {
  for (const sequence of ['RRPR', 'RRRP', 'PRRR']) it(sequence, () => {
    const root = new Object3D(); root.name = 'SCARA'; setNodeId(root, 'scara');
    const drives: RVDrive[] = []; let parent = root;
    for (const [i, kind] of [...sequence].entries()) {
      const node = new Object3D(); node.name = `A${i}`; setNodeId(node, `a${i}`);
      node.position.set(i ? .2 : 0, i ? .03 : 0, 0); parent.add(node); parent = node;
      const drive = new RVDrive(node);
      drive.Direction = kind === 'P' ? DriveDirection.LinearY : DriveDirection.RotationY;
      drive.initDrive(); drives.push(drive);
    }
    const tcp = new Object3D(); tcp.name = 'TCP'; setNodeId(tcp, 'tcp'); tcp.position.x = .1; parent.add(tcp);
    root.userData.realvirtual.RobotIK = { TCP: { address: '#tcp' },
      Axis: drives.map((_, i) => ({ type: 'ComponentReference', componentType: 'Drive', address: `#a${i}` })) };
    const registry = new NodeRegistry(); registry.registerDocument(root);
    root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    drives.forEach(d => registry.register('Drive', NodeRegistry.computeNodePath(d.node), d));
    const robot = new RVRobotIK(root); robot.init({ registry, root, expectSceneReady: true } as ComponentContext);
    root.updateWorldMatrix(true, true);
    try {
      const q = [32, -48, 20, 90], calls: unknown[] = [];
      expect(robot.getAxisDrives()).toEqual(drives);
      expect(bits(robot.getJointChain())).toEqual(bits(chainFromAxisDrives(root, drives, tcp, drives)));
      ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: () => [],
        solveChain: (...args) => { calls.push(bits(args)); return [{ reachable: true, angles: [...q] }]; } });
      const capture = () => {
        calls.length = 0;
        const chain = robot.getJointChain()!, pose = chainFk(chain, q).tcp;
        const target = new Matrix4().compose(new Vector3(...pose.pos), new Quaternion(...pose.quat), new Vector3(1, 1, 1));
        const authored = solveRobotToWorldPose(robot, target, q);
        expect(authored.reachable).toBe(true); expect(linCapable(robot, 4)).toBe(true);
        const lin = linSolveStep(robot, pose.pos, pose.quat, q, new Float64Array(4), {});
        expect(lin).not.toBeNull();
        return bits({ authored, lin, raw: solveChainForRobot(robot, pose.pos, pose.quat),
          fk: chainFk(chain, q), calls: [...calls], opw: robot.getOpwParams() });
      };
      const baseline = capture(), fallback = { node: null, changed: false };
      setRobotToolTcpProvider(() => fallback); robot.invalidateKinematics(); expect(capture()).toEqual(baseline);
      setRobotToolTcpProvider(null); robot.invalidateKinematics(); expect(capture()).toEqual(baseline);
    } finally { robot.dispose(); registry.clear(); }
  });
});

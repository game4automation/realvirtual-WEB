// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Scene } from 'three';
import robot1199Url from '../../realvirtual-WebViewer-Private~/tests/fixtures/robots/Autonox-articc6-1199-3kg.glb?url';
import robot1803Url from '../../realvirtual-WebViewer-Private~/tests/fixtures/robots/Autonox-articc6-1803-20kg.glb?url';
import { WasmIKSolver } from '@rv-private/ik-solver/rv-ik-solver-provider';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { ikSolverRegistry, solvePieperForRobot, targetPoseInBase } from '../src/core/engine/rv-ik-solver';
import { chainFk, orientationErrorDeg, positionErrorMm, type Vec3, type Quat } from '../src/core/engine/rv-robot-fk';
import { chainGeometry, measureWristType } from '../src/core/engine/rv-robot-rig';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';

// Vite fs.allow includes PRIVATE_ROOT. The generated private-test excludes keep
// both literal ?url imports out of a community checkout without that sibling.
describe('plan-2305: measured Autonox Pieper frame', () => {
  beforeAll(async () => {
    const provider = new WasmIKSolver();
    await provider.load();
    expect(provider.tier).not.toBe('none');
    ikSolverRegistry.register(provider);
  }, 120000);

  afterAll(() => { ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); });

  for (const [name, url] of [['articc6-1199', robot1199Url], ['articc6-1803', robot1803Url]]) {
    it(`${name}: singular probes < 0.1 mm / deg; regular probes < 0.01 mm / deg`, async () => {
      const loaded = await loadBakedGLB(url, new Scene(), { data: await (await fetch(url)).arrayBuffer() });
      const robots = loaded.registry.getAll<RVRobotIK>('RobotIK');
      expect(robots).toHaveLength(1);
      const robot = robots[0].instance;
      robot.node.userData.realvirtual.RobotIK.WristType = 'Spherical';
      robot.WristType = 'Spherical';
      robot.node.userData.realvirtual.RobotIK.TcpOrientationSource = 'TcpNode';
      robot.TcpOrientationSource = 'TcpNode';
      robot.reapplyConfig();
      const chain = robot.getJointChain()!;
      expect(chain).not.toBeNull();
      expect(measureWristType(chainGeometry(chain)).wristType).toBe('Spherical');
      expect(robot.getOpwAdapter(), robot.getOpwAdapterRejection() ?? '').not.toBeNull();
      const drives = robot.getAxisDrives();
      expect(drives).toHaveLength(6);
      const current = drives.map(d => d.currentPosition);
      const tcp = robot.getTcpNode()!;
      expect(tcp).not.toBeNull();
      const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
      targetPoseInBase(robot.node.matrixWorld, tcp.matrixWorld, pos, quat, 'chain');
      const samples = [
        { seed: [0, 0, 0, 0, 0, 0], pose: chainFk(chain, [0, 0, 0, 0, 0, 0]).tcp },
        { seed: current, pose: { pos, quat } },
        ...[[25, -30, -45, 35, 40, -55], [-35, 40, -65, -45, -50, 70], [70, 20, -90, 60, 35, 110]]
          .map(seed => ({ seed, pose: chainFk(chain, seed).tcp })),
      ];
      expect(samples).toHaveLength(5);
      for (const [i, { seed, pose }] of samples.entries()) {
        // Current TCP may equal Home too. OPW theta5 detects wrist singularity
        // for every probe, including nonzero drive home offsets/signs.
        const adapter = robot.getOpwAdapter()!;
        const theta5 = adapter.sign[4] * (seed[4] - adapter.offsetDeg[4]) * Math.PI / 180;
        const tolerance = Math.abs(Math.sin(theta5)) < 1e-6 || seed.every(v => v === 0) ? .1 : .01;
        const solutions = solvePieperForRobot(robot, pose.pos, pose.quat);
        expect(solutions, `${name} sample ${i}`).not.toBeNull();
        const angles = ikSolverRegistry.selectClosest(solutions!, seed, drives);
        expect(angles, `${name} sample ${i}: no FK-valid branch`).not.toBeNull();
        const actual = chainFk(chain, angles!).tcp;
        expect(positionErrorMm(actual.pos, pose.pos)).toBeLessThan(tolerance);
        expect(orientationErrorDeg(actual.quat, pose.quat)).toBeLessThan(tolerance);
        for (const slot of solutions!.filter(s => s.reachable)) {
          const checked = chainFk(chain, slot.angles).tcp;
          expect(positionErrorMm(checked.pos, pose.pos)).toBeLessThan(tolerance);
          expect(orientationErrorDeg(checked.quat, pose.quat)).toBeLessThan(tolerance);
        }
      }
    }, 180000);
  }
});

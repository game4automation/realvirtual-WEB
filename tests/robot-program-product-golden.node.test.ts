// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emitProductGoldenFiles, productGoldenRig } from './helpers/robot-program-product-golden';
import { normalizeGolden } from './helpers/robot-program-golden';
import { maxRotDiff, posOf, quatToM4, referenceVendor } from './helpers/robot-coord-reference';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { loadRobotPostProcessor } from '../src/core/robot-program/rv-robot-vendors';
import { ikPathToProgram } from '../src/core/robot-program/rv-ik-path-to-program';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';

describe('ABB/SEW goldens through the real IKPath converter', () => {
  // RAPID §3.88 p.1703, plan-2842 D7. Teach the same joints using each
  // target convention, keeping the physical, rotated TCP fixed.
  it.each([
    ['Spherical', 'Flange', false],
    ['Spherical', 'TcpNode', true],
    ['NonSpherical', 'Flange', true],
  ] as const)('checks the TCP orientation for %s / %s', async (wrist, source, matches) => {
    const config = getAppConfig(), f = productGoldenRig();
    setAppConfig({ ...config, hostedDeploy: true });
    let sample = 0;
    ikSolverRegistry.register({ ...f.provider,
      solvePieper: () => [{ reachable: true, angles: [...f.targets[sample++].AxisPos] }] });
    ikSolverRegistry.resetLiveSolveClaims();
    try {
      f.robot.WristType = wrist;
      f.robot.TcpOrientationSource = source;
      const chain = wrist === 'Spherical' ? f.robot.getPieperJointChain() : f.robot.getJointChain();
      if (!chain) throw new Error('Missing target chain');
      for (const target of f.targets) {
        const { tcp } = chainFk(chain, target.AxisPos);
        target.node.position.fromArray(tcp.pos);
        target.node.quaternion.fromArray(tcp.quat);
      }
      const p = ikPathToProgram(f.path);
      expect(p.refusal).toBeNull();
      expect(p.FkCheck?.status).toBe('ok');
      expect(Math.abs(p.ToolPose!.RotationQuat[3])).toBeLessThan(0.999);
      expect(p.ToolPoseMatchesTargets).toBe(matches);
      const result = (await loadRobotPostProcessor('abb-rapid')).emit(p);
      if (!result.ok) throw new Error(result.refusal.message);
      expect(result.files[0].content.includes('TASK PERS tooldata rv_tool')).toBe(matches);
      if (!matches) expect(result.warnings.join(' ')).toContain('TCP rotation not confirmed');
    } finally { f.dispose(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); setAppConfig(config); }
  });

  it('matches the product-path golden pair with a tilted target and rotated non-axial TCP', async () => {
    const files = await emitProductGoldenFiles();
    expect(Object.keys(files)).toHaveLength(2);
    for (const [name, actual] of Object.entries(files)) {
      const path = new URL(`./fixtures/robot-program/${name}`, import.meta.url);
      if (process.env.RV_UPDATE_ROBOT_PROGRAM_GOLDENS === '1') writeFileSync(path, actual);
      expect(actual, name).toBe(normalizeGolden(readFileSync(path, 'utf8')));
    }
  });

  it.each([[0, 0], [1, 0], [1, NaN]])('refuses target %i with scale %s without returning a partial program', (index, scale) => {
    const config = getAppConfig(), f = productGoldenRig();
    setAppConfig({ ...config, hostedDeploy: true }); ikSolverRegistry.register(f.provider); ikSolverRegistry.resetLiveSolveClaims();
    try {
      const target = f.targets[index].node;
      target.scale.setScalar(scale);
      const program = ikPathToProgram(f.path);
      expect(program.refusal).toMatchObject({ code: 'frame', message: expect.stringContaining(target.name) });
      expect(program.Instructions).toEqual([]);
    } finally { f.dispose(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); setAppConfig(config); }
  });

  it('maps the converter targets against the independent matrix reference without moving the rig', () => {
    const config = getAppConfig(), f = productGoldenRig();
    setAppConfig({ ...config, hostedDeploy: true }); ikSolverRegistry.register(f.provider); ikSolverRegistry.resetLiveSolveClaims();
    try {
      const before = JSON.stringify(f.root.toJSON());
      const program = ikPathToProgram(f.path);
      expect(program.refusal).toBeNull();
      expect(program.FkCheck?.status).toBe('ok');
      expect(program.Instructions).toHaveLength(2);
      for (const [i, motion] of program.Instructions.entries()) {
        // Targets are authored directly in the robot base; no targetPoseInBase
        // or production export conversion is used to calculate the expectation.
        const node = f.targets[i].node;
        const expected = referenceVendor(quatToM4(node.quaternion.toArray(), node.position.toArray()));
        const actual = quatToM4(motion.RotationQuat, motion.PositionMm);
        expect(maxRotDiff(actual, expected)).toBeLessThan(1e-9);
        for (let axis = 0; axis < 3; axis++) expect(posOf(actual)[axis]).toBeCloseTo(posOf(expected)[axis], 9);
        expect(motion.AnglesSource).toBe('solved');
      }
      expect(JSON.stringify(f.root.toJSON())).toBe(before);
    } finally { f.dispose(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); setAppConfig(config); }
  });
});

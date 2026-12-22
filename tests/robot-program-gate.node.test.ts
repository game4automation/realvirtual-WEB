// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { checkRobotProgram } from '../src/core/robot-program/rv-robot-program-gate';
import { newRobotMoveInstruction, newRobotProgram, type RobotInstruction } from '../src/core/robot-program/rv-robot-program';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { loadRobotPostProcessor } from '../src/core/robot-program/rv-robot-vendors';

const config = getAppConfig();
afterEach(() => { ikSolverRegistry.register(null); setAppConfig(config); });

function fixture() {
  const p = newRobotProgram<RobotInstruction>();
  const m = newRobotMoveInstruction();
  m.AnglesSource = 'solved';
  p.Instructions = [m];
  return p;
}

function proHosted() {
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: true, solvePieper: () => [], solveCobot: () => [] });
  setAppConfig({ ...config, hostedDeploy: true });
}

describe('common program gate for every source and motion location', () => {
  it.each([5, 7])('refuses %i axes in a future source before formatting', count => {
    proHosted();
    const p = fixture(); p.Source = 'recording'; p.AxisKinds = Array(count).fill('revolute');
    expect(checkRobotProgram(p, { axisBased: true })?.code).toBe('kinematics');
  });

  it('refuses a linear axis among six and a short vector in a subroutine', () => {
    const p = fixture(); p.AxisKinds = ['revolute', 'revolute', 'prismatic', 'revolute', 'revolute', 'revolute'];
    expect(checkRobotProgram(p, { axisBased: true })?.code).toBe('kinematics');
    delete p.AxisKinds;
    const m = newRobotMoveInstruction(); m.JointAngles = [1, 2, 3, 4, 5];
    p.Subprograms = [{ Name: 'Bad', Instructions: [m] }];
    expect(checkRobotProgram(p, { axisBased: true })?.code).toBe('kinematics');
  });

  it('rechecks tier and local delivery for a runtime-produced program', async () => {
    const p = fixture(); p.Source = 'path'; p.AxisKinds = Array(6).fill('revolute');
    expect(checkRobotProgram(p, { axisBased: true })?.code).toBe('tier');
    proHosted(); setAppConfig({ ...config, hostedDeploy: false });
    const result = (await loadRobotPostProcessor('abb-rapid')).emit(p);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('delivery');
    setAppConfig({ ...config, hostedDeploy: true });
    expect(checkRobotProgram(p, { axisBased: true })).toBeNull();
  });

  it.each(['unavailable', 'failed'] as const)('refuses %s tool claims for LIN inside subprograms, in both modes', async status => {
    const p = fixture();
    const lin = newRobotMoveInstruction(); lin.AnglesSource = 'solved'; lin.MoveType = 'LIN';
    p.Subprograms = [{ Name: 'Linear', Instructions: [lin] }];
    p.FkCheck = { status, reason: 'no checkable tool', positionErrorMm: null, orientationErrorDeg: null, targetName: null };
    for (const axisBased of [true, false]) for (const id of ['abb-rapid', 'sew-srlprg'] as const) {
      const result = (await loadRobotPostProcessor(id, { axisBased })).emit(p);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.refusal.code).toBe('toolchain');
        expect(result.refusal.message).toContain('no checkable tool');
      }
    }
  });

  it('warns for an absent claim, accepts pure joint output and uses actual SEW motion semantics', async () => {
    const p = fixture();
    delete p.FkCheck;
    expect(checkRobotProgram(p, { axisBased: false })).toBeNull();
    expect(p.Warnings.join(' ')).toContain('tool pose not verified');
    p.FkCheck = { status: 'unavailable', reason: 'no TCP', positionErrorMm: null, orientationErrorDeg: null, targetName: null };
    expect((await loadRobotPostProcessor('abb-rapid', { axisBased: true })).emit(p).ok).toBe(true);
    expect((await loadRobotPostProcessor('abb-rapid', { axisBased: false })).emit(p).ok).toBe(false);
    expect((await loadRobotPostProcessor('sew-srlprg', { axisBased: false })).emit(p).ok).toBe(true);
  });

  it('rejects unusable angles in subprograms and invalid frame/call references', () => {
    const p = fixture(); const bad = newRobotMoveInstruction(); bad.Comment = 'Broken sub target';
    p.Subprograms = [{ Name: 'Bad', Instructions: [bad] }];
    expect(checkRobotProgram(p, { axisBased: true })?.message).toContain('Broken sub target');
    p.Subprograms = [];
    p.Instructions = [{ ...newRobotMoveInstruction(), AnglesSource: 'solved', FrameName: 'missing' }];
    expect(checkRobotProgram(p, { axisBased: true })?.code).toBe('frame');
    p.Instructions = [{ Kind: 'Call', Subprogram: 'missing' }];
    expect(checkRobotProgram(p, { axisBased: true })?.code).toBe('subprogram');
  });
});

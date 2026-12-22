// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { gltfPoseToExport, robotProgramInBase } from '../src/core/robot-program/rv-robot-coord';
import { isRobotMoveInstruction, newRobotMoveInstruction, newRobotProgram, type RobotInstruction } from '../src/core/robot-program/rv-robot-program';
import { loadRobotPostProcessor } from '../src/core/robot-program/rv-robot-vendors';
import { framedGoldenProgram } from './helpers/robot-program-frame-golden';
import { maxRotDiff, mul, posOf, quatToM4, referenceVendor } from './helpers/robot-coord-reference';

describe('base conversion and ABB work objects', () => {
  it('bakes glTF frame and target poses with one basis change and one metre-to-mm conversion', () => {
    const p = framedGoldenProgram();
    const frame = [.5, -.5, .5, .5] as const, local = [.5, .5, .5, -.5] as const;
    const origin = [.31, -.12, .47] as const, point = [.1, .023, -.057] as const;
    Object.assign(p.Frames![0], gltfPoseToExport(origin, frame));
    Object.assign(p.Instructions[0], gltfPoseToExport(point, local));
    const expected = referenceVendor(mul(quatToM4(frame, origin), quatToM4(local, point)));
    const baked = robotProgramInBase(p).Instructions[0];
    if (!isRobotMoveInstruction(baked)) throw new Error('expected motion');
    baked.PositionMm.forEach((v, i) => expect(v).toBeCloseTo(posOf(expected)[i], 9));
    expect(maxRotDiff(quatToM4(baked.RotationQuat, baked.PositionMm), expected)).toBeLessThan(1e-12);
  });

  it('composes translation and rotation independently and leaves local input untouched', async () => {
    const p = framedGoldenProgram();
    p.Subprograms = [{ Name: 'Other', Instructions: [{ ...p.Instructions[0] }] }];
    const before = JSON.stringify(p);
    const frame = p.Frames![0], local = p.Instructions[0];
    const expected = mul(quatToM4(frame.RotationQuat, frame.PositionMm), quatToM4(local.RotationQuat, local.PositionMm));
    const baked = robotProgramInBase(p);
    for (const m of [baked.Instructions[0], baked.Subprograms![0].Instructions[0]]) {
      expect(isRobotMoveInstruction(m)).toBe(true);
      if (!isRobotMoveInstruction(m)) throw new Error('expected motion');
      expect(m.FrameName).toBeUndefined();
      posOf(expected).forEach((v, i) => expect(v).toBeCloseTo([80, 250, 330][i], 9));
      m.PositionMm.forEach((v, i) => expect(v).toBeCloseTo(posOf(expected)[i], 9));
      expect(maxRotDiff(quatToM4(m.RotationQuat, m.PositionMm), expected)).toBeLessThan(1e-12);
      expect(m.JointAngles).toEqual(local.JointAngles);
      expect(m.EulerZYXDeg[0]).toBeCloseTo(90, 9);
      expect(m.EulerZYXDeg[2]).toBeCloseTo(90, 9);
    }
    expect(JSON.stringify(p)).toBe(before);
    const pp = await loadRobotPostProcessor('sew-srlprg');
    const result = pp.emit(framedGoldenProgram());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.files[0].content).toContain('LIN X := 80 Y := 250 Z := 330 RotZ := 90 RotY := 0 RotX := 90 BlendDist := 27');
  });

  // E1, plan-2842 §9.3b. Neither 45-degree rotation is itself singular.
  it('warns once per SEW frame after baking main and subprogram targets', async () => {
    const p = framedGoldenProgram();
    const angle = Math.PI / 8;
    p.Frames![0].RotationQuat = [0, Math.sin(angle), 0, Math.cos(angle)];
    p.Instructions[0].RotationQuat = [...p.Frames![0].RotationQuat];
    p.Instructions[0].EulerZYXDeg = [0, 45, 0];
    p.Subprograms = [{ Name: 'Other', Instructions: [{ ...p.Instructions[0] }] }];
    const pp = await loadRobotPostProcessor('sew-srlprg');
    for (const subOnly of [false, true]) {
      if (subOnly) p.Instructions[0].FrameName = undefined;
      const before = structuredClone(p);
      const result = pp.emit(p);
      if (!result.ok) throw new Error(result.refusal.message);
      expect(result.warnings.filter(w => w.includes('gimbal lock'))).toEqual([
        "Target in frame 'Fixture': gimbal lock (|B|>89 deg) after conversion to base.",
      ]);
      if (!subOnly) expect(result.files[0].content).toContain('RotY := 90 RotX := 0');
      expect(p).toEqual(before);
    }
  });

  it('emits local ABB targets with wobjdata, base targets with wobj0 and no WObj on joint moves', async () => {
    const p = framedGoldenProgram();
    const base = { ...p.Instructions[0], FrameName: undefined, Comment: 'Base' };
    const joint = { ...p.Instructions[0], MoveType: 'PTP' as const, Comment: 'Joint' };
    p.Instructions.push(base, joint);
    const pp = await loadRobotPostProcessor('abb-rapid');
    const result = pp.emit(p);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.refusal.message);
    const text = result.files[0].content;
    expect(text).toContain('TASK PERS wobjdata rv_wobj1 := [FALSE, TRUE, "", [[100, 200, 300], [0.707107, 0, 0, 0.707107]], [[0, 0, 0], [1, 0, 0, 0]]];');
    expect(text).toContain('CONST robtarget p_p0 := [[50, 20, 30], [0.707107, 0.707107, 0, 0]');
    expect(text).toContain('MoveL p_p0, v200, z20, rv_tool \\WObj:=rv_wobj1;');
    expect(text).toContain('MoveL p_p1, v200, z20, rv_tool \\WObj:=wobj0;');
    expect(text).toContain('MoveAbsJ jt_p2, v200, z20, rv_tool;');
    expect(text.split('\n').filter(l => l.includes('MoveAbsJ')).every(l => !l.includes('WObj'))).toBe(true);
  });

  it('uses distinct generated work object identifiers even when display names sanitize alike', async () => {
    const p = framedGoldenProgram();
    p.Frames!.push({ ...p.Frames![0], Name: 'Fixture!', Version: 2 });
    p.Instructions.push({ ...p.Instructions[0], FrameName: 'Fixture!' });
    const result = (await loadRobotPostProcessor('abb-rapid')).emit(p);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.files[0].content).toContain('wobjdata rv_wobj2');
      expect(result.files[0].content).toContain('\\WObj:=rv_wobj2;');
    }
  });

  it('preserves frame-less objects and joint vectors, side effects and unframed poses', () => {
    const p = newRobotProgram<RobotInstruction>();
    const m = newRobotMoveInstruction(); m.AnglesSource = 'solved';
    const dwell = { Kind: 'Dwell' as const, Seconds: 2 };
    p.Instructions = [m, dwell];
    expect(robotProgramInBase(p)).toBe(p);
    p.Frames = framedGoldenProgram().Frames;
    const baked = robotProgramInBase(p);
    expect(baked.Instructions[0]).toBe(m);
    expect(baked.Instructions[1]).toBe(dwell);
  });
});

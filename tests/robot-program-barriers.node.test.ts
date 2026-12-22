// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { ABBRapidPostProcessor } from '../src/core/robot-program/vendors/rv-abb-rapid';
import { SewSrlPrgPostProcessor } from '../src/core/robot-program/vendors/rv-sew-srlprg';
import { newRobotMoveInstruction, newRobotProgram, type RobotInstruction, type RobotMoveInstruction,
  type RobotProgram } from '../src/core/robot-program/rv-robot-program';

class ObservedSew extends SewSrlPrgPostProcessor {
  prepared!: RobotProgram;
  override generate(p: RobotProgram): string { this.prepared = p; return super.generate(p); }
}

describe('plan-2408 abstract stand-still barriers for ABB and SEW', () => {
  it('preserves blending across action-free calls and stops before actions at a called subprogram entry', () => {
    const p = newRobotProgram<RobotInstruction>();
    const m: RobotMoveInstruction = { ...newRobotMoveInstruction(), AnglesSource: 'solved', EnableBlending: true, BlendRadiusMm: 27 };
    p.Instructions = [m, { Kind: 'Call', Subprogram: 'Other' }];
    p.Subprograms = [{ Name: 'Other', Instructions: [{ ...m, EnableBlending: false }] }];
    const pp = new ABBRapidPostProcessor(), plain = pp.emit(p);
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      expect(plain.files[0].content).toContain('MoveAbsJ jt_p0, v500, z20, tool0;');
      expect(plain.warnings.join(' ')).not.toContain('stand-still barrier');
    }
    p.Subprograms[0].Instructions.unshift({ Kind: 'Dwell', Seconds: 1 });
    const barrier = pp.emit(p);
    expect(barrier.ok).toBe(true);
    if (barrier.ok) {
      expect(barrier.files[0].content).toContain('MoveAbsJ jt_p0, v500, fine, tool0;');
      expect(barrier.warnings.join(' ')).toContain('stand-still barrier');
    }
    p.Instructions = [{ Kind: 'Call', Subprogram: 'Tail' }, { Kind: 'Dwell', Seconds: 1 }];
    p.Subprograms = [{ Name: 'Tail', Instructions: [{ Kind: 'Call', Subprogram: 'Inner' }] },
      { Name: 'Inner', Instructions: [m] }];
    const returning = pp.emit(p);
    expect(returning.ok).toBe(true);
    if (returning.ok) {
      expect(returning.files[0].content).toContain('MoveAbsJ jt_p0, v500, fine, tool0;');
      expect(returning.warnings.join(' ')).toContain('Inner[0]');
    }
  });
  it.each(['dwell', 'wait', 'output', 'pick', 'place', 'Dwell', 'WaitInput', 'SetOutput', 'Call'])('%s forces exact stops in main and subprograms', kind => {
    const move = (over: Partial<RobotMoveInstruction> = {}): RobotMoveInstruction => ({ ...newRobotMoveInstruction(), AnglesSource: 'solved', ...over });
    const effect: Partial<RobotMoveInstruction> = kind === 'dwell' ? { DwellSec: 0.25 }
      : kind === 'wait' ? { WaitSignalName: 'Ready' } : kind === 'output' ? { SetSignalName: 'Clamp' }
      : kind === 'pick' || kind === 'place' ? { PickPlaceSignalName: 'Grip', PickPlaceSignalValue: kind === 'pick' } : {};
    const instructions: RobotInstruction[] = [move(), move({ ...effect, MoveType: 'LIN', EnableBlending: true, BlendRadiusMm: 27, Comment: 'Barrier' })];
    if (kind === 'Dwell') instructions.push({ Kind: 'Dwell', Seconds: 0.25 });
    if (kind === 'WaitInput' || kind === 'SetOutput') instructions.push({ Kind: kind, Signal: { Name: 'Signal', Resolved: true }, Value: true });
    if (kind === 'Call') instructions.push({ Kind: 'Call', Subprogram: 'Action' });
    instructions.push(move());
    const p = newRobotProgram<RobotInstruction>(); p.Instructions = instructions;
    p.ToolPose = { PositionMm: [0, 0, 120], RotationQuat: [0, 0, 0, 1] };
    p.ToolPoseMatchesTargets = true;
    p.FkCheck = { status: 'ok', reason: 'fixture', positionErrorMm: 0, orientationErrorDeg: 0, targetName: 'Start' };
    p.Subprograms = [{ Name: 'Sub', Instructions: instructions }, { Name: 'Action', Instructions: [{ Kind: 'Dwell', Seconds: 1 }] }];
    const before = JSON.stringify(p.Instructions);
    const abb = new ABBRapidPostProcessor().emit(p), sewProcessor = new ObservedSew(), sew = sewProcessor.emit(p);
    expect(abb.ok && sew.ok).toBe(true);
    if (!abb.ok || !sew.ok) throw new Error('unexpected refusal');
    expect(abb.files[0].content).toContain('MoveL p_p1, v500, fine, rv_tool \\WObj:=wobj0;');
    expect(abb.files[0].content).toContain('MoveL p_p4, v500, fine, rv_tool \\WObj:=wobj0;');
    expect(abb.files[0].content).not.toContain(', z20,');
    expect(sew.files[0].content).toContain('BlendDist := 0');
    expect(sew.files[0].content).not.toContain('BlendDist := 27');
    for (const result of [abb, sew]) {
      expect(result.warnings.filter(w => w.includes('stand-still barrier'))).toHaveLength(2);
      expect(result.warnings.join(' ')).toContain('main[1]');
      expect(result.warnings.join(' ')).toContain('Sub[1]');
    }
    // SEW's existing unsupported-subprogram contract remains intact. The common
    // pass still normalizes its body before the vendor decides whether to emit.
    expect(sew.warnings.join(' ')).toContain('subprogram "Sub" is unsupported');
    expect(sewProcessor.prepared.Subprograms![0].Instructions[1]).toMatchObject({ EnableBlending: false, BlendRadiusMm: 0 });
    expect(JSON.stringify(p.Instructions)).toBe(before);
  });
});

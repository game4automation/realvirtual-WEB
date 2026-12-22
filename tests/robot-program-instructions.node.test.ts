// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { RobotPostProcessor } from '../src/core/robot-program/rv-robot-postprocessor';
import { newRobotMoveInstruction, newRobotProgram, type RobotInstruction,
  type RobotMoveInstruction, type RobotProgram, type RobotToolPose } from '../src/core/robot-program/rv-robot-program';
import { loadRobotPostProcessor } from '../src/core/robot-program/rv-robot-vendors';

class HookProcessor extends RobotPostProcessor {
  readonly displayName = 'Hooks'; readonly fileExtension = '.txt';
  getFileName() { return 'hooks'; }
  protected override setFrame(p: RobotProgram) { this.addLine(`frames ${p.Frames?.length ?? 0}`); }
  protected override setToolPose(pose: RobotToolPose) { this.addLine(`tool ${JSON.stringify(pose)}`); }
  protected override selectFrame(m: RobotMoveInstruction) { this.addLine(`frame ${m.FrameName ?? 'base'}`); }
  protected override moveJ(m: RobotMoveInstruction) { this.addLine(`joint ${m.JointSpeedDegS}/${m.JointAccelDegS2}`); }
  protected override moveL() { this.addLine('linear'); }
  protected override setDigitalOutput(s: string, v: boolean) { this.addLine(`out ${s} ${v}`); }
  protected override waitDigitalInput(s: string, v: boolean) { this.addLine(`in ${s} ${v}`); }
  protected override waitTime(s: number) { this.addLine(`dwell ${s}`); }
  protected override callSubprogram(s: string) { this.addLine(`call ${s}`); }
  protected override beginSubprogram(s: string) { this.addLine(`begin ${s}`); return true; }
  protected override endSubprogram(s: string) { this.addLine(`end ${s}`); }
}

function fixture() {
  const p = newRobotProgram<RobotInstruction>();
  p.Name = 'Instructions';
  const m = newRobotMoveInstruction(); m.AnglesSource = 'solved';
  m.JointSpeedDegS = 60; m.JointAccelDegS2 = 120;
  m.FrameName = 'Work';
  m.SetSignalName = 'LegacySet'; m.WaitSignalName = 'LegacyWait'; m.DwellSec = 0.5;
  p.Frames = [{ Name: 'Work', Version: 3, ControllerNumber: 2, PositionMm: [1, 2, 3], RotationQuat: [0, 0, 0, 1] }];
  p.ToolPose = { PositionMm: [10, 20, 150], RotationQuat: [0, 0, Math.SQRT1_2, Math.SQRT1_2] };
  p.ToolPoseMatchesTargets = true;
  p.FkCheck = { status: 'ok', reason: 'checked fixture', positionErrorMm: 0, orientationErrorDeg: 0, targetName: 'P0' };
  p.Instructions = [m, { Kind: 'SetOutput', Signal: { Name: 'Clamp', Number: 0, Resolved: true }, Value: false },
    { Kind: 'WaitInput', Signal: { Name: 'Ready', Number: 1, Resolved: true }, Value: true },
    { Kind: 'Dwell', Seconds: 2 }, { Kind: 'Call', Subprogram: 'Finish' }];
  p.Subprograms = [{ Name: 'Finish', Instructions: [{ Kind: 'Dwell', Seconds: 3 }] }];
  return p;
}

describe('extended neutral model and vendor hooks', () => {
  it('dispatches legacy motion, dynamics, frame, full tool, IO, dwell, call and subroutine hooks in order', () => {
    const p = fixture(); const result = new HookProcessor().emit(p);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.files[0].content.split('\n').filter(Boolean)).toEqual([
      `tool ${JSON.stringify(p.ToolPose)}`, 'frames 1', 'frame Work', 'joint 60/120',
      'out LegacySet true', 'dwell 0.5', 'in LegacyWait true',
      'out Clamp false', 'in Ready true', 'dwell 2', 'call Finish', 'begin Finish', 'dwell 3', 'end Finish',
    ]);
    expect(p.Frames![0].Version).toBe(3);
    expect(p.Frames![0].ControllerNumber).toBe(2);
  });

  it('emits standalone instructions and subprograms in ABB, with constants before every procedure', async () => {
    const p = fixture();
    p.Subprograms![0].Instructions.push({ ...newRobotMoveInstruction(), Kind: 'Move', AnglesSource: 'solved', MoveType: 'LIN', FrameName: 'Work' });
    const pp = await loadRobotPostProcessor('abb-rapid');
    const first = pp.emit(p), second = pp.emit(p);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('unexpected refusal');
    const text = first.files[0].content;
    expect(text).toContain('SetDO Clamp, 0;');
    expect(text).toContain('WaitDI Ready, 1;');
    expect(text).toContain('WaitTime 2;');
    expect(text).toContain('rv_sub0;');
    expect(text).toContain('PROC rv_sub0()');
    expect(text).toContain('MoveL p_p1, v500, fine, rv_tool \\WObj:=rv_wobj1;');
    expect(text.indexOf('CONST robtarget p_p1')).toBeLessThan(text.indexOf('PROC main()'));
    expect(text.indexOf('PROC rv_sub0()')).toBeGreaterThan(text.indexOf('rv_sub0;'));
    expect(text.indexOf('SetDO Clamp')).toBeLessThan(text.indexOf('WaitDI Ready'));
    expect(second.files[0].content).toBe(text);
    expect(second.warnings).toEqual(first.warnings);
  });

  it('emits standalone SEW IO/dwell and warns explicitly for unsupported calls/subprograms', async () => {
    const p = fixture();
    const result = (await loadRobotPostProcessor('sew-srlprg')).emit(p);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.refusal.message);
    expect(result.files[0].content).toContain('Clamp := 0');
    expect(result.files[0].content).toContain('WAIT_UNTIL Ready == 1');
    expect(result.files[0].content).toContain('WAIT_TIME 2000\n');
    expect(result.files[0].content).not.toContain('WAIT_TIME 3000\n');
    expect(result.warnings.join(' ')).toContain('Call "Finish" is unsupported');
    expect(result.warnings.join(' ')).toContain('subprogram "Finish" is unsupported');
  });

  it('warns for an unresolved standalone signal rather than dropping it', async () => {
    const p = newRobotProgram<RobotInstruction>();
    p.Instructions = [{ Kind: 'SetOutput', Signal: { Name: 'UNMAPPED_DO_Clamp', Resolved: false }, Value: true }];
    const result = (await loadRobotPostProcessor('abb-rapid')).emit(p);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.files[0].content).toContain('SetDO UNMAPPED_DO_Clamp, 1;');
    expect(result.warnings.join(' ')).toContain('placeholder');
  });
});

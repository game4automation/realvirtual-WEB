// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { newRobotMoveInstruction, newRobotProgram } from '../../src/core/robot-program/rv-robot-program';
import { loadRobotPostProcessor } from '../../src/core/robot-program/rv-robot-vendors';
import { normalizeGolden } from './robot-program-golden';

/** Export-basis frame Rz(90), local Rx(90): world [80,250,330], quaternion [.5,.5,.5,.5]. */
export function framedGoldenProgram() {
  const p = newRobotProgram(); p.Name = 'Frame Golden';
  p.ToolPose = { PositionMm: [10, -20, 150], RotationQuat: [0, 0, 0, 1] };
  p.ToolPoseMatchesTargets = true;
  const h = Math.SQRT1_2;
  p.Frames = [{ Name: 'Fixture', PositionMm: [100, 200, 300], RotationQuat: [0, 0, h, h], Version: 1 }];
  p.FkCheck = { status: 'ok', reason: 'fixture', positionErrorMm: 0, orientationErrorDeg: 0, targetName: 'Local' };
  const m = newRobotMoveInstruction(); m.AnglesSource = 'solved'; m.MoveType = 'LIN';
  m.FrameName = 'Fixture'; m.PositionMm = [50, 20, 30]; m.RotationQuat = [h, 0, 0, h]; m.EulerZYXDeg = [90, 0, 0];
  m.Comment = 'Local'; m.LinSpeedMmS = 250; m.EnableBlending = true; m.BlendRadiusMm = 27;
  p.Instructions = [m];
  return p;
}

export async function emitFramedGoldenFiles(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const vendor of ['abb-rapid', 'sew-srlprg'] as const) {
    const pp = await loadRobotPostProcessor(vendor, { generatedAt: new Date(2026, 10, 24, 13, 5, 7),
      uuid: '00000000-0000-4000-8000-000000000000' });
    const result = pp.emit(framedGoldenProgram());
    if (!result.ok) throw new Error(result.refusal.message);
    files[`${vendor}-frame${pp.fileExtension}`] = normalizeGolden(result.files[0].content);
  }
  return files;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { targetPoseInBase } from '../../src/core/engine/rv-ik-solver';
import { gltfPoseToExport, quaternionToEulerZYX, fillConfigFlags } from '../../src/core/robot-program/rv-robot-coord';
import { newRobotMoveInstruction, newRobotProgram } from '../../src/core/robot-program/rv-robot-program';
import { loadRobotPostProcessor } from '../../src/core/robot-program/rv-robot-vendors';

/** Fixed path, including identity, tool-down and tilted LIN/PTP poses. */
export function goldenProgram() {
  const p = newRobotProgram();
  p.Name = 'Coordinate Golden';
  p.SourceRobotName = 'ReferenceRobot';
  p.ToolPose = gltfPoseToExport([-0.01, 0.02, 0.15], [0, 0, 0, 1]);
  p.ToolPoseMatchesTargets = true;
  p.FkCheck = { status: 'ok', reason: 'fixture', positionErrorMm: 0, orientationErrorDeg: 0, targetName: 'P0' };
  const poses = [
    { t: [0.5123, -0.2347, 0.3311], r: [0, 0, 0] },
    { t: [0.6011, 0.1873, 0.2209], r: [180, 0, 37] },
    { t: [0.4402, -0.3121, 0.4517], r: [160, 15, -40] },
    { t: [0.3876, 0.2654, 0.1998], r: [20, -35, 90] },
  ];
  p.Instructions = poses.map(({ t, r }, i) => {
    const m = newRobotMoveInstruction();
    const world = new Matrix4().compose(new Vector3(...t), new Quaternion().setFromEuler(
      new Euler(...r.map(v => v * Math.PI / 180) as [number, number, number], 'XYZ')), new Vector3(1, 1, 1));
    const pos: [number, number, number] = [0, 0, 0];
    const quat: [number, number, number, number] = [0, 0, 0, 1];
    targetPoseInBase(new Matrix4(), world, pos, quat, 'chain');
    const exported = gltfPoseToExport(pos, quat);
    m.PositionMm = exported.PositionMm;
    m.RotationQuat = exported.RotationQuat;
    m.EulerZYXDeg = quaternionToEulerZYX(m.RotationQuat).euler;
    m.MoveType = i === 1 || i === 2 ? 'LIN' : 'PTP';
    m.JointAngles = [135 - 7 * i, -45 + 3 * i, -10, -12 + i, -30 + 11 * i, 51 - 4 * i];
    fillConfigFlags(m.JointAngles, m.Config);
    m.AnglesSource = 'solved';
    m.Comment = `P${i}`;
    m.LinSpeedMmS = 250;
    m.JointSpeedPct = 80;
    m.EnableBlending = i === 1;
    m.BlendRadiusMm = i === 1 ? 27 : 0;
    if (i === 2) {
      m.SetSignalName = 'DO_Clamp';
      m.WaitSignalName = 'DI_Ready';
      m.DwellSec = 1.5;
      m.PickPlaceSignalName = 'GRIPPER_tool0';
      m.PickPlaceSignalValue = true;
    }
    return m;
  });
  return p;
}

/** Normalize only platform line endings and trailing whitespace. */
export function normalizeGolden(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map(line => line.replace(/[\t ]+$/g, '')).join('\n');
}

export async function emitGoldenFiles(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const axisBased of [true, false]) for (const vendor of ['abb-rapid', 'sew-srlprg'] as const) {
    const processor = await loadRobotPostProcessor(vendor, {
      axisBased, generatedAt: new Date(2026, 10, 24, 13, 5, 7),
      uuid: '00000000-0000-4000-8000-000000000000',
    });
    const result = processor.emit(goldenProgram());
    if (!result.ok) throw new Error(result.refusal.message);
    for (const file of result.files) out[`${vendor}-${axisBased ? 'axis' : 'cart'}${processor.fileExtension}`] = normalizeGolden(file.content);
  }
  return out;
}

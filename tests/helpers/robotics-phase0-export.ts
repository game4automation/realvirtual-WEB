// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { vi } from 'vitest';
import { newRobotMoveInstruction, newRobotProgram, type RobotInstruction, type RobotProgram } from '../../src/core/robot-program/rv-robot-program';
import type { RobotPostProcessor } from '../../src/core/robot-program/rv-robot-postprocessor';

export const exportCases = ['valid', 'barriers', 'blend-action', 'invalid'] as const;
export type ExportCase = typeof exportCases[number];

/** Small, neutral hand-built input; no licence/solver bypass and no saved model. */
export function exportProgram(kind: ExportCase): RobotProgram {
  const p = newRobotProgram<RobotInstruction>();
  p.Name = 'Phase0 Reference'; p.SourceRobotName = 'Phase0Robot';
  p.ToolName = 'fixture_tcp'; p.ToolPose = { PositionMm: [0, 0, 120], RotationQuat: [0, 0, 0, 1] };
  p.FkCheck = { status: 'ok', reason: 'phase0 fixture', positionErrorMm: 0, orientationErrorDeg: 0, targetName: 'P0' };
  const move = (i: number) => ({ ...newRobotMoveInstruction(), AnglesSource: 'solved' as const,
    JointAngles: [10 + i, -20, 30, -40, 50, -60], PositionMm: [400 + i * 100, 200, 300] as [number, number, number],
    RotationQuat: [0, 0, 0, 1] as [number, number, number, number], Comment: `P${i}`,
    EnableBlending: i === 1, BlendRadiusMm: i === 1 ? 27 : 0 });
  p.Instructions = [move(0), move(1), move(2)];
  if (kind === 'invalid') p.Instructions = [];
  if (kind === 'blend-action') p.Instructions.splice(2, 0, { Kind: 'Dwell', Seconds: 0.25 });
  if (kind === 'barriers') {
    p.Instructions = [move(0), { ...move(1), SetSignalName: 'Clamp', WaitSignalName: 'Ready', DwellSec: 0.5 },
      { Kind: 'Call', Subprogram: 'Job' }, { Kind: 'Dwell', Seconds: 1 }, move(2)];
    p.Subprograms = [{ Name: 'Job', Instructions: [move(1)] }];
  }
  return p;
}

interface PreparationSurface {
  refuse(p: RobotProgram): unknown;
  withStandstillBarriers(p: RobotProgram): RobotProgram;
  prepare?(p: RobotProgram): RobotProgram;
}

/** Spies wrap existing methods only. Counts are PER call, including repeated calls on one instance. */
export function observeExport(pp: RobotPostProcessor, p: RobotProgram, path: 'emit' | 'generate', extraCounts: () => Record<string, number> = () => ({})) {
  const surface = pp as unknown as PreparationSurface;
  const validation = vi.spyOn(surface, 'refuse');
  const standstill = vi.spyOn(surface, 'withStandstillBarriers');
  const preparation = surface.prepare ? vi.spyOn(surface, 'prepare') : null;
  const before = JSON.stringify(p);
  try {
    const results = [];
    for (let call = 0; call < 2; call++) {
      validation.mockClear(); standstill.mockClear(); preparation?.mockClear();
      const extraBefore = extraCounts();
      let output;
      try { output = { returned: pp[path](p) }; }
      catch (error) { output = { threw: error instanceof Error ? error.message : String(error) }; }
      const extraAfter = extraCounts();
      results.push({ ...output, counts: { validation: validation.mock.calls.length,
        standstill: standstill.mock.calls.length, preparation: preparation?.mock.calls.length ?? 0,
        ...Object.fromEntries(Object.entries(extraAfter).map(([key, value]) => [key, value - (extraBefore[key] ?? 0)])) } });
    }
    if (JSON.stringify(p) !== before) throw new Error('Phase0 input was mutated');
    // JSON encoding deliberately records the public wire shape (undefined keys omitted).
    return JSON.parse(JSON.stringify(results));
  } finally { validation.mockRestore(); standstill.mockRestore(); preparation?.mockRestore(); }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { PoseCheckResult } from './rv-collision-pose-check';

export interface PathSamplingParams { sampleDeg?: number; sampleMm?: number; maxSamples?: number }

export type CheckedPose = Extract<PoseCheckResult, { status: 'ok' }>;
export interface CollisionSegment {
  index: number; mode: 'ptp' | 'lin' | 'pose'; checked: boolean; reason?: string;
  capped?: boolean; samples: number; minGapMm: number | null; minGapMovingMm: number | null;
}
export interface PathCollisionResult {
  checked: boolean | 'partial'; reason?: string; kind?: 'not-ready' | 'no-role';
  approximate: true; approximateReason: string;
  samples: number; samplesCoarse: number; samplesRefined: number;
  params: Required<PathSamplingParams>;
  hits: { segment: number; t: number; axes: number[]; pair: NonNullable<CheckedPose['pair']>; startContact?: true }[];
  segments: CollisionSegment[];
  minGapMm: number | null; minGapKind: CheckedPose['minGapKind']; minGapMovingMm: number | null;
  closest?: { segment: number; t: number; axes: number[]; nearest: CheckedPose['nearestMoving']; basis: 'moving' };
  ms: number;
}

/** Upper bound for the path length of any point of the moving parts, in millimetres.
 * Inputs are ordered base to tip (index 0 = base axis); joint values are degrees for rotary
 * axes and millimetres for linear axes; endpoint radii are metres (rotary axes only).
 * Evaluated TIP FIRST with the recurrence D_j = D_{j+1} + (rotary_j ? d_j * (R_j + D_{j+1}) : d_j),
 * D_n = 0, in metres, where d_j is |qB_j - qA_j| in rad (rotary) or metres (linear) and
 * R_j = max(radiiA_j, radiiB_j). While axis j turns, a point is at most R_j + D_{j+1} from it
 * (its distance to axis j only changes through the axes outside j), so axis j adds at most
 * d_j * (R_j + D_{j+1}). The result is D_0 * 1000. Invalid inputs or non-finite arithmetic yield Infinity.
 * Why the endpoint radius is enough for joint-space (PTP) interpolation: (1) the recurrence bounds the
 * displacement between two configurations with the radii of the START configuration only, because the
 * drift of the outer parts is already inside D_{j+1}; (2) a touch at an intermediate pose C needs
 * |P(C)-P(A)| >= gapA and |P(C)-P(B)| >= gapB, hence bound(A->C, radii of A) >= gapA and
 * bound(B->C, radii of B) >= gapB; (3) A->C covers the deltas scaled by t and B->C by (1-t); the bound is
 * convex in that scaling, 0 at 0 and monotone in the radii, so bound(A->C) + bound(B->C) <= travel(A,B)
 * with R = max(R(A), R(B)). Thus gapA + gapB > travel proves no touch in between. This holds for PTP only:
 * for LIN the joint path between two coarse poses is not linear, a known approximation named in
 * approximateReason. */
export function travelBoundMm(
  qA: readonly number[], qB: readonly number[], radiiA: readonly number[], radiiB: readonly number[], rotary: readonly boolean[],
): number {
  const count = qA.length;
  if (qB.length !== count || radiiA.length !== count || radiiB.length !== count || rotary.length !== count) return Infinity;
  let inner = 0;
  for (let j = count - 1; j >= 0; j--) {
    if (![qA[j], qB[j], radiiA[j], radiiB[j]].every(Number.isFinite)
      || radiiA[j] < 0 || radiiB[j] < 0) return Infinity;
    const radius = Math.max(radiiA[j], radiiB[j]);
    const delta = Math.abs(qB[j] - qA[j]) * (rotary[j] ? Math.PI / 180 : 1 / 1000);
    inner += rotary[j] ? delta * (radius + inner) : delta;
  }
  const millimetres = inner * 1000;
  return Number.isFinite(millimetres) ? millimetres : Infinity;
}

/** Pure adaptive schedule. Nearest-neighbour ties use the lower sample index. */
export function sampleSegment<P, E extends { collided: boolean; minGapMm: number | null; minGapMovingMm: number | null }>(
  steps: number, poseAt: (t: number, neighbour?: P) => P | null, evaluate: (pose: P) => E,
  maxSamples = 200,
  // Called only with two real coarse poses: a missing pose stops the schedule (failedIndex) before any interval is judged.
  travel?: (a: P, b: P) => number,
) {
  const limit = Number.isInteger(maxSamples) && maxSamples >= 2 ? maxSamples : 200;
  const requested = Math.max(0, Math.ceil(steps));
  const n = Math.min(requested, limit - 1);
  const entries: { index: number; t: number; pose: P; result: E }[] = [];
  let samplesCoarse = 0, samplesRefined = 0, failedIndex: number | undefined;
  const visit = (index: number, refined: boolean) => {
    let neighbour: typeof entries[number] | undefined;
    for (const entry of entries) {
      if (!neighbour || Math.abs(entry.index - index) < Math.abs(neighbour.index - index)
        || (Math.abs(entry.index - index) === Math.abs(neighbour.index - index) && entry.index < neighbour.index)) neighbour = entry;
    }
    const t = n === 0 ? 0 : index / n;
    const pose = poseAt(t, neighbour?.pose);
    if (pose === null) { failedIndex = index; return false; }
    entries.push({ index, t, pose, result: evaluate(pose) });
    if (refined) samplesRefined++; else samplesCoarse++;
    return true;
  };
  for (let i = 0; i <= n; i += 2) if (!visit(i, false)) break;
  if (failedIndex === undefined && n % 2 === 1) visit(n, false);
  if (failedIndex === undefined) {
    const coarse = new Map(entries.map(e => [e.index, e]));
    for (let i = 1; i < n; i += 2) {
      const a = coarse.get(i - 1)!, b = coarse.get(i + 1)!;
      const gapA = a.result.minGapMovingMm, gapB = b.result.minGapMovingMm;
      // Null means no obstacle: even an infinite travel bound cannot flag it.
      const refine = !travel || a.result.collided || b.result.collided
        || (gapA !== null && gapB !== null && gapA + gapB <= travel(a.pose, b.pose));
      if (refine && !visit(i, true)) break;
    }
  }
  entries.sort((a, b) => a.index - b.index);
  return { n, capped: requested > n, entries, failedIndex,
    samples: samplesCoarse + samplesRefined, samplesCoarse, samplesRefined };
}

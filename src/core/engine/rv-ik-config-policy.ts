// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isRotation } from './rv-coordinate-utils';
import { resolveAxisPositions, validateAxisPos, type AxisAngleDrive } from './rv-axis-angle-utils';
import { classifyArmConfiguration } from './rv-ik-arm-flags';
import { configurationOfAngles, selectConfiguredSolution, type ArmConfiguration } from './rv-ik-configured-solution';
import type { JointChainParams } from './rv-ik-solver';

export type PointReference = { kind: 'own' | 'previous' | 'home' | 'preferred'; seed: number[] };
const EPS = 1e-6;

function windowOf(d: AxisAngleDrive) {
  const lo = d.UseLimits ? d.LowerLimit : -Infinity, hi = d.UseLimits ? d.UpperLimit : Infinity;
  const bounded = Number.isFinite(lo) && Number.isFinite(hi);
  const range = bounded ? hi - lo : isRotation(d.Direction) ? 360 : 1000;
  return { lo, hi, range, center: bounded ? (lo + hi) / 2 : 0 };
}

export function exactPose(q: unknown, drives: readonly AxisAngleDrive[]): q is number[] {
  return validateAxisPos(q, drives.length) && q.every((v, i) => {
    const { lo, hi } = windowOf(drives[i]);
    return v >= lo && v <= hi;
  });
}

export function preferredReference(drives: readonly AxisAngleDrive[]): PointReference {
  return { kind: 'preferred', seed: drives.map(d => isRotation(d.Direction) ? windowOf(d).center : d.currentPosition) };
}

export function preferredHome(drives: readonly AxisAngleDrive[], chain: JointChainParams | null) {
  if (!chain || drives.length !== 6 || !drives.every(d => isRotation(d.Direction))) return null;
  const q = drives.map((d, i) => {
    const { lo, hi, range, center } = windowOf(d);
    const v = i === 0 || i === 3 || i === 5 ? center : 0;
    return Math.max(lo + .1 * range, Math.min(hi - .1 * range, v));
  });
  const preferred = (pose: number[]) => {
    const flags = classifyArmConfiguration(chain, pose);
    return !flags.metrics.refusal && flags.shoulder === 'front' && flags.elbow === 'up';
  };
  if (preferred(q)) return q;
  // A straight or folded home may face backwards. Bend the elbow first,
  // then sweep the shoulder. Keep the wrist free and the original turn centres.
  const samples = (i: number) => {
    const { lo, hi, range, center } = windowOf(drives[i]);
    const clamp = (v: number) => Math.max(lo + .1 * range, Math.min(hi - .1 * range, v));
    return new Set([q[i], 90, -90, center, 45, -45, 135, -135, 180, -180].map(clamp));
  };
  const elbows = samples(2);
  for (const shoulder of samples(1)) for (const elbow of elbows) {
    const pose = [...q];
    pose[1] = shoulder;
    pose[2] = elbow;
    if (preferred(pose)) return pose;
  }
  return null;
}

/** One representation per axis. Only a genuine half-turn tie admits a second choice. */
export function pointAngles(q: readonly number[], drives: readonly AxisAngleDrive[], seed: readonly number[]) {
  const angles = resolveAxisPositions(q, drives, [], seed);
  if (!angles) return null;
  for (const [i, d] of drives.entries()) {
    const v = angles[i], delta = v - seed[i];
    if (!isRotation(d.Direction) || Math.abs(Math.abs(delta) - 180) > EPS) continue;
    const { lo, hi } = windowOf(d), other = v - Math.sign(delta) * 360;
    if (other >= lo && other <= hi && Math.min(other - lo, hi - other) > Math.min(v - lo, hi - v)) angles[i] = other;
  }
  return angles;
}

export function pointCost(q: readonly number[], drives: readonly AxisAngleDrive[], seed: readonly number[]) {
  let cost = 0, centered = 0, reserve = true;
  for (const [i, d] of drives.entries()) {
    const { lo, hi, range, center } = windowOf(d);
    if (range <= EPS) continue;
    const margin = Math.min(q[i] - lo, hi - q[i]);
    reserve &&= margin >= .05 * range;
    cost += (i < 3 ? 2 : 1) * Math.abs(q[i] - seed[i]) / range + .5 * Math.max(0, 1 - margin / (.1 * range));
    if (i === 3 || i === 5) centered += Math.abs(q[i] - center) / range;
  }
  return { cost, centered, reserve };
}

function matches(chain: JointChainParams | null, ref: PointReference, angles: number[]) {
  if (!chain || configurationOfAngles(chain, angles).refusal === 'configuration-geometry-unsupported') return true;
  const candidate = classifyArmConfiguration(chain, angles);
  if (ref.kind === 'preferred') return candidate.shoulder === 'front' && candidate.elbow === 'up';
  const base = configurationOfAngles(chain, ref.seed);
  if (!base.configuration && ref.kind !== 'home') return true;
  if (base.refusal === 'configuration-geometry-unsupported') return true;
  const required = classifyArmConfiguration(chain, ref.seed);
  return (['shoulder', 'elbow', 'wrist'] as const).every(k =>
    required[k] === 'undetermined' || candidate[k] === 'undetermined' || required[k] === candidate[k]);
}

/** Input order is the reachable solver list, so an explicit index and the toolbar agree. */
export function choosePointSolution(solutions: readonly number[][], drives: readonly AxisAngleDrive[],
  chain: JointChainParams | null, ref: PointReference, requested: ArmConfiguration = 'Auto', index?: number) {
  const preferred = ref.kind === 'preferred', costSeed = preferred ? drives.map(d => d.currentPosition) : ref.seed;
  const rows = solutions.flatMap((raw, solutionIndex) => {
    const angles = pointAngles(raw, drives, ref.seed);
    if (!angles) return [];
    const classified = configurationOfAngles(chain, angles);
    return [{ angles, solutionIndex, ...classified, ...pointCost(angles, drives, costSeed),
      matches: matches(chain, ref, angles) }];
  });
  const reserveTier = (candidates: typeof rows) => {
    const reserved = candidates.filter(r => r.reserve);
    return reserved.length ? reserved : candidates;
  };
  // Only an automatic first pose may trade the preferred class for reserve.
  const reserveFirst = preferred && requested === 'Auto' && index === undefined;
  const candidates = reserveFirst ? reserveTier(rows) : rows;
  const hasMatch = candidates.some(r => r.matches);
  let pool = candidates;
  if (requested !== 'Auto') {
    pool = rows.filter(r => r.configuration === requested);
    if (!pool.length) {
      const result = selectConfiguredSolution(rows.map(r => ({ reachable: true, angles: r.angles })),
        ref.seed, drives, chain, requested);
      return { refusal: result.refusal ?? 'configuration-no-solution', choice: null };
    }
  } else if (index !== undefined) pool = rows.filter(r => r.solutionIndex === index);
  else if (hasMatch) pool = candidates.filter(r => r.matches);
  if (!reserveFirst) pool = reserveTier(pool);
  if (reserveFirst && !hasMatch) {
    // Without front/up the J4/J6 centre must not pick the whole arm: weigh every axis against the centres (D23).
    const centre = pool.map(r => pointCost(r.angles, drives, ref.seed).cost), minimum = Math.min(...centre);
    pool = pool.filter((_, i) => centre[i] <= minimum + EPS);
  } else if (preferred && pool.some(r => r.refusal !== 'configuration-geometry-unsupported')) {
    const minimum = Math.min(...pool.map(r => r.centered));
    pool = pool.filter(r => r.centered <= minimum + EPS);
  }
  const best = pool.sort((a, b) => a.cost - b.cost || a.solutionIndex - b.solutionIndex)[0];
  if (!best) return { refusal: 'configuration-no-solution', choice: null };
  return { refusal: null, choice: {
    angles: best.angles, solutionIndex: best.solutionIndex, configuration: best.configuration,
    configurationReason: best.refusal, configurationChanged: !preferred && !best.matches,
    preferredConfigurationUnreachable: preferred && !hasMatch,
    reference: ref.kind, reserve: best.reserve,
  } };
}

export type PointDecision = NonNullable<ReturnType<typeof choosePointSolution>['choice']>;

export function needsColdStart(choice: PointDecision | null) {
  return !choice || choice.configurationChanged || choice.preferredConfigurationUnreachable || !choice.reserve;
}

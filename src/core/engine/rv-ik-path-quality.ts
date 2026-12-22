// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolveAxisPositions, validateAxisPos } from './rv-axis-angle-utils';
import { isRotation } from './rv-coordinate-utils';
import { configurationOfAngles, type ArmConfiguration } from './rv-ik-configured-solution';
import type { RVIKPath } from './rv-ik-path';
import type { JointChainParams } from './rv-ik-solver';
import { chainFk, orientationErrorDeg, positionErrorMm, type RobotPose } from './rv-robot-fk';
import type { RVRobotIK } from './rv-robot-ik';
import { externalAxisOf } from './rv-external-axis-link';
import { computeExternalAxisFrame } from './rv-external-axis-frame';

export interface PathQualityParams {
  turnFlipDeg?: number;
  turnFlipMaxRotationDeg?: number;
  axisDeltaDeg?: number;
  jointTravelRatio?: number;
  minTcpMotion?: number;
  limitMargin?: number;
}

export interface PathNote {
  index: number;
  reason: string;
  code?: 'config-change' | 'config-unknown' | 'turn-flip' | 'axis-delta-gt-180'
    | 'joint-travel-ratio' | 'limit-margin' | 'home-at-limit' | 'loop-closure' | 'unknown';
  axis?: number;
  deltaDeg?: number;
  margin?: number;
  ratio?: number;
}

type Point = { q: number[]; tcp: RobotPose; configuration: ArmConfiguration | null };
type PathIssue = { index: number; code: string; refusal: string };

/** A replacement and a path check report the same transition between known classes. */
export function pathConfigurationChange(from: ArmConfiguration | null, to: ArmConfiguration | null, linear: boolean) {
  if (!from || !to || from === to) return;
  return linear
    ? { code: 'lin-config' as const,
      refusal: 'LIN changes arm configuration. Insert an intermediate PTP waypoint or change the destination to PTP.' }
    : { code: 'config-change' as const, reason: from + ' to ' + to };
}

/** One transient accumulator per full query. The class comes from the same
 * physical chain as the editor, the TCP from the replay FK (including Pieper). */
export function pathQuality(path: RVIKPath, robot: RVRobotIK, fk: JointChainParams | null,
  params: PathQualityParams, notes: PathNote[], issues: PathIssue[]) {
  const drives = robot.getAxisDrives(), chain = robot.getJointChain();
  const raw = robot.node.userData.realvirtual?.RobotIK?.HomeJoints;
  const home = validateAxisPos(raw, drives.length) ? raw : null;
  const link = externalAxisOf(robot), rail = link && computeExternalAxisFrame(link);
  const summary = { configurationChanges: 0, turnFlips: 0, jointTravel: 0, minReserve: null as number | null, unknown: 0 };
  const skipped = new Set<number>();
  const axes = drives.map(d => {
    const lo = d.UseLimits ? d.LowerLimit : -Infinity, hi = d.UseLimits ? d.UpperLimit : Infinity;
    const rotary = isRotation(d.Direction);
    return { lo, hi, rotary, range: Number.isFinite(hi - lo) ? hi - lo : rotary ? 360 : 1000 };
  });
  const unknown = (index: number, reason: string, code: 'config-unknown' | 'unknown' = 'unknown') => {
    if (!skipped.has(index)) { skipped.add(index); summary.unknown++; }
    notes.push({ index, code, reason });
  };
  function margins(q: readonly number[], index: number) {
    axes.forEach(({ lo, hi, range }, i) => {
      if (range <= 1e-6) return;
      const margin = Math.min(q[i] - lo, hi - q[i]) / range;
      if (!Number.isFinite(margin)) return;
      if (index >= 0) summary.minReserve = Math.min(summary.minReserve ?? Infinity, margin);
      if (margin < (params.limitMargin ?? .1)) notes.push({ index, axis: i + 1, margin,
        code: index < 0 ? 'home-at-limit' : 'limit-margin', reason: 'Low joint reserve' });
    });
  }
  if (home) margins(home, -1);
  if (path.StartPath) unknown(-1, 'StartPath');
  if (path.nextPath) unknown(path.targets.length, 'StartNextPath');

  function point(index: number, q: number[] | null, pose: RobotPose | null): Point | null {
    const target = path.targets[index];
    if (q) margins(q, index);
    if (!q || !pose) {
      unknown(index, !fk ? 'missing-tcp-chain' : target.hasReplayAngles(drives.length) ? 'joint-limits' : 'no-angles', 'config-unknown');
      return null;
    }
    if (link && (!rail || !Number.isFinite(target.ExternalAxisPos))) {
      unknown(index, 'missing-rail-frame');
      return null;
    }
    const { configuration, refusal } = configurationOfAngles(chain, q);
    if (!configuration) unknown(index, refusal ?? 'unknown class', 'config-unknown');
    const tcp: RobotPose = { pos: [...pose.pos], quat: pose.quat };
    if (rail) for (let k = 0; k < 3; k++) tcp.pos[k] += rail.direction[k] * rail.unitsPerMm * target.ExternalAxisPos;
    return { q, tcp, configuration };
  }

  function segment(index: number, from: Point | null, to: Point | null): ((angles: readonly number[]) => void) | undefined {
    const target = path.targets[index], before = path.targets[index ? index - 1 : path.targets.length - 1];
    if (before.ToolChange !== 'None' || target.ToolChange !== 'None') {
      unknown(index, 'tool-change');
      return;
    }
    if (before.EnableBlending || target.EnableBlending) {
      unknown(index, 'blending');
      return;
    }
    if (!from || !to) {
      if (!skipped.has(index)) unknown(index, 'missing preceding pose');
      return;
    }
    const rotation = orientationErrorDeg(from.tcp.quat, to.tcp.quat);
    const translation = positionErrorMm(from.tcp.pos, to.tcp.pos, robot.node.matrixWorld.elements) / 1000;
    const motion = translation + rotation / 180;
    let travel = 0;
    axes.forEach(({ range, rotary }, i) => {
      if (range <= 1e-6) return;
      const delta = Math.abs(to.q[i] - from.q[i]);
      travel += delta / range;
      if (!rotary) return;
      if ((i === 3 || i === 5) && delta >= (params.turnFlipDeg ?? 270) && rotation <= (params.turnFlipMaxRotationDeg ?? 90)) {
        summary.turnFlips++;
        notes.push({ index, code: 'turn-flip', axis: i + 1, deltaDeg: delta, reason: 'Large wrist turn for a small TCP rotation' });
      } else if (delta > (params.axisDeltaDeg ?? 180)) {
        notes.push({ index, code: 'axis-delta-gt-180', axis: i + 1, deltaDeg: delta, reason: 'Check the commanded turn on the controller' });
      }
    });
    summary.jointTravel += travel;
    if (motion >= (params.minTcpMotion ?? .01) && travel / motion > (params.jointTravelRatio ?? 3)) {
      notes.push({ index, code: 'joint-travel-ratio', ratio: travel / motion, reason: 'Large joint travel relative to TCP motion' });
    }
    // Replay always enters the first point by PTP, including on loop restart.
    const linear = index > 0 && target.InterpolationToTarget === 'Linear';
    let last: ArmConfiguration | null = from.configuration, changed = false, singular = false;
    function observe(next: ArmConfiguration | null) {
      const change = !changed && pathConfigurationChange(last, next, linear);
      if (change) {
        changed = true;
        summary.configurationChanges++;
        if (change.code === 'lin-config') issues.push({ index, ...change });
        else notes.push({ index, ...change });
      }
      if (next) last = next;
    }
    observe(to.configuration);
    if (!linear) return;
    last = from.configuration;
    return (angles: readonly number[]) => {
      const { configuration, refusal } = configurationOfAngles(chain, angles);
      if (!configuration && !singular) {
        singular = true;
        unknown(index, refusal ?? 'unknown LIN sample', 'config-unknown');
      }
      observe(configuration);
    };
  }

  let first: Point | null = null, previous: Point | null = null;
  return {
    summary,
    unknown,
    seed(index: number) {
      return (index ? previous?.q : home) ?? path.targets[index].AxisPos;
    },
    visit(index: number, q: number[] | null, tcp: RobotPose | null) {
      const next = point(index, q, tcp);
      if (!index) {
        first = next;
        if (path.targets[0].ToolChange !== 'None') unknown(0, 'tool-change');
        if (path.targets[0].EnableBlending) unknown(0, 'blending');
      }
      const sample = index ? segment(index, previous, next) : undefined;
      previous = next;
      return sample;
    },
    finish() {
      if (!path.LoopPath || !path.targets.length) return;
      notes.push({ index: 0, code: 'loop-closure', reason: 'Last to first waypoint' });
      // Re-enter on the nearest legal turn. Avoid reporting the first point's
      // reserve twice when the loop comes back to the original representation.
      const q = previous && resolveAxisPositions(path.targets[0].AxisPos, drives, [], previous.q);
      const start = first;
      if (q && fk && start && q.some((v, i) => v !== start.q[i])) {
        segment(0, previous, point(0, q, chainFk(fk, q).tcp));
      } else segment(0, previous, start);
    },
  };
}

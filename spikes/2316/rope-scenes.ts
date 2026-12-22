// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2 (spike): the two gripper choreographies as pure functions of time, shared by
// the Node measurement (S8) and the browser page (S8b). All lengths here are METRES (MuJoCo side).
import type { RodOptions, Vec3 } from './rod-model';

/** Phase A writer rules 1, 2 and 5: stiff edge, stiff flex contact, stiff weld (rod-model default). */
export const STIFF_EDGE = { edgeSolref: [0.004, 1] as [number, number], edgeSolimp: [0.95, 0.99, 0.001] as [number, number, number] };
export const STIFF_CONTACT = { contactSolref: [0.004, 1] as [number, number], contactSolimp: [0.95, 0.99, 0.001] as [number, number, number] };

const smooth = (x: number) => { const c = Math.min(1, Math.max(0, x)); return c * c * (3 - 2 * c); };

export interface RopeSkip {
  /** Rope length, mm. Segments are 25 mm, linear density 0.3 kg/m (as the Phase A cable). */
  lengthMm: number;
  /** Distance between the two grippers while swinging, mm (< length: the rope hangs). */
  chordMm: number;
  /** Radius of the gripper circle, mm, and revolutions per second. */
  radiusMm: number;
  hz: number;
  /** Phase of the second gripper against the first, degrees (0 = in phase). */
  phaseDeg: number;
  /** Height of the circle centres above the floor, mm. */
  heightMm: number;
  bendStiffness: number;
  timestep: number;
  fingers?: boolean;
  floor?: boolean;
  /** Segment length, mm (default 25). */
  segmentMm?: number;
  /** Edge (length) equality override; default = Phase A rule 1 (STIFF_EDGE). */
  edgeSolref?: [number, number];
  edgeSolimp?: [number, number, number];
  /** Weld override; default = Phase A rule 5 (0.004 1 / 0.95 0.99 0.001). */
  weldSolref?: [number, number];
  weldSolimp?: [number, number, number];
  /** Feed-forward of the gripper target in seconds (compensates the weld's tracking lag). */
  leadS?: number;
}

export const ROPE_SKIP_DEFAULT: RopeSkip = { lengthMm: 1500, chordMm: 1000, radiusMm: 300, hz: 1, phaseDeg: 0,
  heightMm: 1200, bendStiffness: 0, timestep: 0.002 };

export const SKIP_TIMES = { inward: 1.5, settle: 1.5, ramp: 1 };

/** Rope straight at full length between the two grippers, both welds active from the start. */
export function ropeSkipOptions(s: RopeSkip): RodOptions {
  const segments = Math.round(s.lengthMm / (s.segmentMm ?? 25));
  return { id: 'skip', segments, lengthMm: s.lengthMm, massKg: 0.3 * s.lengthMm / 1000, heightMm: s.heightMm,
    table: s.floor ?? false, timestep: s.timestep, bendStiffness: s.bendStiffness, twistStiffness: s.bendStiffness,
    points: [{ vertex: 0, active: true, fingers: s.fingers }, { vertex: segments, active: true, fingers: s.fingers }],
    ...STIFF_EDGE, ...STIFF_CONTACT,
    ...(s.edgeSolref ? { edgeSolref: s.edgeSolref } : {}), ...(s.edgeSolimp ? { edgeSolimp: s.edgeSolimp } : {}),
    ...(s.weldSolref ? { solref: s.weldSolref } : {}), ...(s.weldSolimp ? { solimp: s.weldSolimp } : {}) };
}

/** Time at which the steady circle starts, and the angle swept until then. */
export const skipSteadyStart = () => SKIP_TIMES.inward + SKIP_TIMES.settle + SKIP_TIMES.ramp;

/**
 * Gripper targets at time t: move inward to the chord, wait, then run up to a circle in the
 * plane across the rope (y/z), like two people turning a skipping rope.
 */
export function ropeSkipTargets(s: RopeSkip, t: number): Vec3[] {
  const half = s.lengthMm / 2000;
  const inward = (s.lengthMm - s.chordMm) / 2000 * smooth(t / SKIP_TIMES.inward);
  const tc = t - SKIP_TIMES.inward - SKIP_TIMES.settle;
  const omega = 2 * Math.PI * s.hz;
  const theta = tc <= 0 ? 0 : tc < SKIP_TIMES.ramp ? omega * tc * tc / (2 * SKIP_TIMES.ramp)
    : omega * SKIP_TIMES.ramp / 2 + omega * (tc - SKIP_TIMES.ramp);
  const r = s.radiusMm / 1000 * smooth(tc / SKIP_TIMES.ramp);
  return [-1, 1].map((side, k): Vec3 => {
    const a = theta + (k ? s.phaseDeg * Math.PI / 180 : 0);
    return [side * (half - inward), r * Math.sin(a), s.heightMm / 1000 + r * Math.cos(a)];
  });
}

/** Phase A S3 as an endless run: lift 400 mm in 1 s (chord 800 mm), then swing +-300 mm at 1 Hz. */
export function pendulumTargets(origins: number[][], t: number): Vec3[] {
  const lift = Math.min(1, t);
  const ts = Math.max(0, t - 1);
  return origins.map((p): Vec3 => [p[0] - Math.sign(p[0]) * 0.1 * lift, p[1] + 0.3 * Math.sin(2 * Math.PI * ts), p[2] + 0.4 * lift]);
}

/** Closed finger pair around a gripper position (boxes of rod-model: half thickness 4 mm). */
export function fingerTargets(anchor: number[], radius: number): Vec3[] {
  return [-1, 1].map((side): Vec3 => [anchor[0], anchor[1] + side * (radius + 0.004), anchor[2]]);
}

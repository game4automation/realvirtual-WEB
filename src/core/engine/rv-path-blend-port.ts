// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// tier-boundary 5/7: optional provider; only this seam is eager.
// signals 6: the provider identifies its private writer.
// component-model 7: authored mm/deg, including derived units.
import type { RVRobotIK } from './rv-robot-ik';
import type { NodeRegistry } from './rv-node-registry';
import type { RVDrive } from './rv-drive';
import type { RVIKTarget } from './rv-ik-target';
import type { ExternalAxisLink } from './rv-external-axis-types';

export interface PathBlendTargetSpec {
  motion?: 'lin' | 'ptp'; // Omitted = LIN, for existing providers/callers.
  ptpPercent?: { velocity: number; acceleration: number; deceleration: number; jerk: number }; // (0,100].
  corner?: { kind: 'lin-lin' | 'ptp-ptp' | 'lin-ptp' | 'ptp-lin'; mm: number;
    fractionPred: number; fractionSucc: number };
  address?: { index: number; name: string }; // Owner path is the chain label.
  radiusMm?: number; // Authored action sphere, distinct from the requested trim distance.
  axisPos: readonly number[]; // Unwrapped deg, drive order.
  linearSpeed: number; // mm/s
  linearAcceleration: number; // mm/s^2
  cornerMm?: number; // Tangent distance at this target; absent = halt.
  // plan-2397 P6b: rail value of this target in mm (ExternalAxisPos); present exactly when the chain has `externalAxis`.
  externalAxisMm?: number;
}
export interface PathBlendChainSpec {
  owner: object;
  label: string;
  robot: RVRobotIK;
  registry: NodeRegistry;
  drives: readonly RVDrive[];
  linearSpeed: number; // First target, mm/s.
  linearAcceleration: number; // First target, mm/s^2.
  // plan-2397 P6b: the robot's linked rail; the provider then runs seven channels (rail = channel 6, mm).
  externalAxis?: ExternalAxisLink;
}
export interface PathBlendPoll {
  // Append-only notices. An unmatched curve addresses the driver with an undefined index.
  corners: readonly { reason: 'curve-rejected' | 'ptp-limit-clamped' | 'radius-clamped' | 'rejected'; index: number | undefined; detail: string }[];
  done: number; // Successful commands, in order.
  failed: string | null;
  stopped: boolean; // Controlled halt has reached standstill.
}
export interface PathBlendDriver {
  enqueue(target: PathBlendTargetSpec): boolean;
  step(dt: number, out: Float64Array): boolean;
  poll(): PathBlendPoll;
  halt(): void;
  release(): void;
}
export interface PathBlendRun {
  readonly active: boolean;
  tryStart(target: RVIKTarget): boolean;
  step(dt: number): void;
  abort(reason: string): void;
  dispose(): void;
}
export type CreatePathBlendDriver = (spec: PathBlendChainSpec) => PathBlendDriver | null;

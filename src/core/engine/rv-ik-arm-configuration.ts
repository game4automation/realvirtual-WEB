// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { isReleased } from '../rv-release-gate';
import type { IKSolution } from './rv-ik-solver';
import { solutionAxisDelta, type SolutionAxisKinds } from './rv-ik-solution-utils';

/** The original analytical solver slot, before reachability/deduplication/limit filtering.
 * No shoulder/elbow/wrist flags or turn counts are exposed by today's provider.
 * Numerical seed indices are not stable arm configurations and are deliberately omitted.
 */
export interface IkArmConfiguration { readonly solver: 'pieper'; readonly branch: number }
export interface RecordedIkConfiguration { readonly path: string; readonly configuration: IkArmConfiguration }

export function pieperConfigurationOf(
  raw: readonly IKSolution[], angles: readonly number[], kinds?: SolutionAxisKinds,
): IkArmConfiguration | undefined {
  if (!isReleased('robot.armConfiguration')) return undefined;
  const matches = raw.flatMap((s, branch) => s.reachable && s.angles.length === angles.length
    && s.angles.every((v, i) => Number.isFinite(v) && Number.isFinite(angles[i]) && solutionAxisDelta(v, angles[i], i, kinds) <= 0.05)
    ? [branch] : []);
  // At a singularity several slots may describe the same configuration. Do not guess a label.
  return matches.length === 1 ? { solver: 'pieper', branch: matches[0] } : undefined;
}

// Diagnostic metadata only, never document state, an op or input to a solve.
const pointConfigurations = new WeakMap<Object3D, { configuration: IkArmConfiguration; angles: number[]; pose: number[] }>();

export function rememberPointConfiguration(node: Object3D, configuration: IkArmConfiguration | undefined,
  angles: readonly number[], position: readonly number[], quaternion: readonly number[]): void {
  if (!isReleased('robot.armConfiguration')) return;
  pointConfigurations.delete(node);
  if (configuration) pointConfigurations.set(node, { configuration: { ...configuration }, angles: [...angles], pose: [...position, ...quaternion] });
}

/** A failed/undone edit must not make an old solve look like the current point's configuration. */
export function pointConfigurationOf(node: Object3D): IkArmConfiguration | undefined {
  if (!isReleased('robot.armConfiguration')) return undefined;
  const saved = pointConfigurations.get(node);
  const angles: unknown = node.userData?.realvirtual?.IKTarget?.AxisPos;
  if (!saved || !Array.isArray(angles) || saved.angles.length !== angles.length
    || !saved.angles.every((v, i) => v === angles[i])) return undefined;
  const pose = [...node.position.toArray(), ...node.quaternion.toArray()];
  if (!saved.pose.every((v, i) => Math.abs(v - pose[i]) <= 1e-9)) return undefined;
  return { ...saved.configuration };
}

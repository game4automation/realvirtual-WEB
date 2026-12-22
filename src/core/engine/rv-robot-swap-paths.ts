// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { PointOutcome } from '../hmi/robot-point-policy';
import type { PointDecision, PointReference } from './rv-ik-config-policy';
import { pathConfigurationChange } from './rv-ik-path-quality';

export interface SwapPoint {
  address: string;
  prev: unknown;
  rail: unknown;
  mode: 'Fixed' | 'Auto';
  shared: boolean;
  linear: boolean;
}

interface SolvedPoint {
  point: SwapPoint;
  solved: PointOutcome | null;
  change?: ReturnType<typeof pathConfigurationChange>;
}

/** Walk every occurrence in Path order. A repeated address has one stored
 * AxisPos, so reuse its new solution and check each incoming transition. */
export function solveSwapPaths(paths: SwapPoint[][], start: PointReference,
  solve: (point: SwapPoint, ref: PointReference) => PointOutcome) {
  const results = new Map<string, SolvedPoint>();
  for (const path of paths) {
    let previous: PointDecision | undefined;
    for (const point of path) {
      let row = results.get(point.address);
      if (!row) {
        const ref: PointReference = previous ? { kind: 'previous', seed: [...previous.angles] } : start;
        row = { point, solved: point.shared ? null : solve(point, ref) };
        results.set(point.address, row);
      }
      const next = row.solved?.decision;
      if (!next) continue; // An unresolved point cannot seed the next one.
      if (previous) row.change ??= pathConfigurationChange(previous.configuration, next.configuration, point.linear);
      previous = next;
    }
  }
  return results;
}

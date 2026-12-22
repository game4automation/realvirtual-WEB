// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-external-axis-registry.ts - the link registry of the external axis (plan-2397 Phase 2, NF8). Loads on demand
 * with the feature `external-axis`; the engine reads it through `externalAxisOf` (rv-external-axis-link.ts, the
 * eager seam) and the hooks. Types and the frame contract: rv-external-axis-types.ts.
 */

import type { RVRobotIK } from './rv-robot-ik';
import { ikSolverRegistry } from './rv-ik-solver';
import { externalAxisHooks, notifyExternalAxisLinksChanged } from './rv-external-axis-link';
import type { ExternalAxisLink } from './rv-external-axis-types';

const links = new Map<RVRobotIK, ExternalAxisLink>();

/** Register the link of a robot; returns the unregister function. A second link for one robot replaces the first. */
export function registerExternalAxisLink(link: ExternalAxisLink): () => void {
  links.set(link.robot, link);
  notifyExternalAxisLinksChanged();
  return () => { if (links.get(link.robot) === link) { links.delete(link.robot); notifyExternalAxisLinksChanged(); } };
}

/** The usable external axis of `robot` (what the hooks answer), or null. */
export function usableExternalAxisLink(robot: RVRobotIK): ExternalAxisLink | null {
  const link = links.get(robot);
  return link && link.unusable === null ? link : null;
}

/** The link even when unusable (diagnostics). */
export function externalAxisLinkOf(robot: RVRobotIK | null | undefined): ExternalAxisLink | null {
  return robot ? links.get(robot) ?? null : null;
}

/** Test seam: drop every link. */
export function resetExternalAxisLinks(): void { links.clear(); notifyExternalAxisLinksChanged(); }

/** Can a pose be solved on an external axis right now (hooks installed AND a capable provider loaded)? */
export function externalSolveAvailable(): boolean { return externalAxisHooks() !== null && ikSolverRegistry.canSolveExternal; }

/** Rail limits in mm; null when the drive has no limits (Auto needs them, replay does not). */
export function externalAxisLimits(link: ExternalAxisLink): { lowerMm: number; upperMm: number } | null {
  const d = link.drive;
  return d.UseLimits && Number.isFinite(d.LowerLimit) && Number.isFinite(d.UpperLimit)
    ? { lowerMm: Math.min(d.LowerLimit, d.UpperLimit), upperMm: Math.max(d.LowerLimit, d.UpperLimit) } : null;
}

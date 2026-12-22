// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-placement-root-pick — the mode-scoped placement-root promotion
 * (contract-bake-picking rule 15a, Vincent 2026-12-09).
 *
 * A hit inside a placed asset (`LayoutObject`) resolves to the placement root
 * ONLY in the authoring modes listed here, where the placement is the unit the
 * user moves, locks and deletes. In every other mode (HMI, commissioning, DES,
 * any custom mode, no mode at all) the innermost pick owner wins, exactly as in
 * the main model: a Drive or Sensor inside a placement is hovered and selected
 * itself. Geometry of a placement that no pickable node owns still resolves to
 * the placement root there — that is the bake registry's answer
 * (`BakeRegistry.resolveHit`), not this override.
 */

import type { Object3D } from 'three';
import type { AncestorOverrideFn } from './rv-raycast-manager';

/** Modes in which a hit inside a placement resolves to the placement root. */
export const PLACEMENT_ROOT_PICK_MODES: ReadonlySet<string> = new Set(['planner', 'editor']);

/** Nearest ancestor-or-self carrying the `LayoutObject` placement stamp. */
export function findLayoutObjectAncestor(node: Object3D): Object3D | null {
  for (let current: Object3D | null = node; current; current = current.parent) {
    const rv = current.userData?.realvirtual as Record<string, unknown> | undefined;
    if (rv?.LayoutObject) return current;
  }
  return null;
}

/**
 * The ancestor override the viewer installs per model load. `activeMode` is
 * read per hit, so a mode switch needs no re-registration.
 */
export function createPlacementRootOverride(
  activeMode: () => string | null | undefined,
): AncestorOverrideFn {
  return (node) => {
    const mode = activeMode();
    if (!mode || !PLACEMENT_ROOT_PICK_MODES.has(mode)) return null;
    return findLayoutObjectAncestor(node);
  };
}

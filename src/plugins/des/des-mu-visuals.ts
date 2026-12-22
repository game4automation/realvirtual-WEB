// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * des-mu-visuals.ts — the visible MUs of a DES run, for the consumers outside the
 * runner (LOP #465): picking (the core MuReconciler in the DES workspace) and the
 * MU data readers (`TransportFacade.forEachMU` → Inspector, labels).
 *
 * A DES MU is a logical record in the runner's `DESManager`; its `visual` is a
 * runtime clone (`RVSource.spawnMU(true)`), the same `RVMovingUnit` type the
 * continuous transport manager lists. A headless MU (FastForward) has no visual yet
 * and is skipped, as is a retired slot. Lives next to the runner on purpose: the
 * runner file keeps its line budget, and the kernel sees this only through the
 * optional `SimDesControl.forEachMuVisual` the runner factory attaches.
 */

import type { RVMovingUnit, InstancedMovingUnit } from '../../core/engine/rv-mu';
import type { DESRunner } from './des-runner';

/** A visible DES MU (the runtime clone of the logical MU). */
export type DesMuVisual = RVMovingUnit | InstancedMovingUnit;

/** Visit every visible MU of `runner`'s current run. Allocation-free. */
export function forEachDesMuVisual(runner: Pick<DESRunner, 'getManager'>, fn: (mu: DesMuVisual) => void): void {
  const manager = runner.getManager();
  const n = manager.muCount;
  for (let i = 0; i < n; i++) {
    const mu = manager.getMU(i) as { retired?: boolean; visual?: DesMuVisual | null } | null;
    if (!mu || mu.retired) continue;
    const visual = mu.visual;
    if (!visual) continue;
    // The MU data store keys a DES MU by its logical id (the manager slot), not by the
    // visual clone's engine id — readers resolve it through `muDataIdOf`.
    (visual as { muDataId?: number }).muDataId = i;
    fn(visual);
  }
}

/**
 * Give a runner instance the structural `SimDesControl.forEachMuVisual` the kernel
 * exposes (`desControl()` returns the runner itself). Called by the runner factory.
 */
export function attachMuVisualAccess<T extends Pick<DESRunner, 'getManager'>>(runner: T): T & { forEachMuVisual(fn: (mu: DesMuVisual) => void): void } {
  Object.defineProperty(runner, 'forEachMuVisual', {
    value: (fn: (mu: DesMuVisual) => void): void => forEachDesMuVisual(runner, fn),
    enumerable: false,
    configurable: true,
  });
  return runner as T & { forEachMuVisual(fn: (mu: DesMuVisual) => void): void };
}

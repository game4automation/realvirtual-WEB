// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Work-state report of a material-flow component into the statistics.
 *
 * `self.setState` only names the FSM phase; the utilisation buckets (Working /
 * Blocked / Empty) are booked through the canonical `self.statState` channel. A
 * component that holds parts for a while (processing station, behaviour-script
 * station) calls {@link reportWorkState} after each of its hooks: the HELD parts
 * decide, the component never names a state itself.
 */
import type { MaterialFlowSelf } from './material-flow-self';

/** Books Empty (holds nothing), Blocked (every held part waits for a full successor) or Working. */
export function reportWorkState(self: Pick<MaterialFlowSelf, 'mus' | 'statState'>): void {
  const held = self.mus;
  if (held.length === 0) { self.statState('Empty'); return; }
  for (let i = 0; i < held.length; i++) {
    if (held[i].isBlocked !== true) { self.statState('Working'); return; }
  }
  self.statState('Blocked');
}

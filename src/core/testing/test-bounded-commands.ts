// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Audited finite operations; transport timeout metadata alone is insufficient. */
export const TEST_BOUNDED_COMMANDS: readonly string[] = [
  // Synchronous pause state, reset and speed writes, without waiting for simulation.
  'sim.playPause', 'sim.reset', 'sim.speedOverride',
  // Synchronous store mutations and iteration over the current forced signals.
  'signal.force', 'signal.unforce', 'signal.unforceAll',
  // Fault installation loads at most its feature module, never waits for a fault
  // transition; clearing iterates the current fault table synchronously.
  'test.fault.set', 'test.fault.clear',
  // Synchronous snapshot of current scope and signal state.
  'test.scope.status',
  // Finite inventory traversal; spawn optionally activates MU data then performs
  // one synchronous spawn/placement, never waits for arrival or a panel.
  'mu.list', 'mu.spawn',
  // Identified writer calls; asset fan-out traverses current placements only.
  'signal.setBool', 'signal.setFloat', 'signal.setText',
];

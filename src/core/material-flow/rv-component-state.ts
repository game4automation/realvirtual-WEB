// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-component-state.ts — the ONE vocabulary of component states (plan-971).
 * Names, free flags and declaration validation live in the import-free
 * rv-state-names.ts so eager consumers do not load colours or resolution.
 *
 * A material-flow component books time into a state. The core states below are
 * the shared vocabulary: each has a colour and a `free` flag (free = the time
 * does NOT count towards utilisation). The DES statistics, the chart colours and
 * the continuous StateStatistics all READ from this table.
 *
 * A component DEFINITION may declare extra states (`states: [{ name, color,
 * free, core }]`, in the file, not in code). An extra state maps onto one core
 * state: the comparison view aggregates onto `core`, the detail shows the name.
 * A name that is neither core nor declared is never booked silently — the caller
 * reports a `component-state-unknown` Problem.
 */

import { CORE_STATE_FLAGS, type CoreStateName, type ExtraStateDecl } from './rv-state-names';
export { CORE_STATE_NAMES, freeStateNames, validateExtraStates } from './rv-state-names';
export type { CoreStateName, ExtraStateDecl } from './rv-state-names';

export interface CoreStateSpec {
  readonly name: CoreStateName;
  /** CSS colour of the state (chart, badge, tooltip). */
  readonly color: string;
  /** true = free time, not counted towards utilisation. */
  readonly free: boolean;
}

/**
 * The table. `free` follows the DES convention (Blocked counts as occupied).
 * The continuous StateStatistics historically also treated Blocked as free; that
 * legacy divergence is kept explicit in rv-state-statistics.ts (LEGACY_FREE_STATES).
 */
const STATE_COLORS: Readonly<Record<CoreStateName, string>> = {
  Working: '#00c853', // vivid green
  Charging: '#d500f9', // violet (vehicles, plan-612)
  Transport: '#00b8d4', // cyan
  Slowed: '#ff6d00', // deep orange - set apart from Blocked amber (plan-558)
  Setup: '#2979ff', // vivid blue
  Paused: '#ffa726', // light orange (the DES tooltip colour since plan-644)
  Blocked: '#ffab00', // amber
  Empty: '#90a4ae', // neutral grey
  Idle: '#cfd8dc', // light grey
  Stopped: '#ff1744', // red (plan-558)
  Failure: '#f44336', // strong red
};

export const COMPONENT_STATES: readonly CoreStateSpec[] = Object.freeze(
  CORE_STATE_FLAGS.map(({ name, free }) => ({ name, color: STATE_COLORS[name], free })),
);

const BY_LOWER = new Map<string, CoreStateSpec>(COMPONENT_STATES.map((s) => [s.name.toLowerCase(), s]));

/** A resolved state: its own name, colour, free flag and the core state it counts as. */
export interface ResolvedState {
  readonly name: string;
  readonly color: string;
  readonly free: boolean;
  readonly core: CoreStateName;
  readonly extra: boolean;
}

/** Core state of `name` (case-insensitive), else undefined. */
export function coreStateOf(name: string): CoreStateSpec | undefined {
  return BY_LOWER.get(name.toLowerCase());
}

/**
 * Resolves `name` against the core table, then the declared extras. Core names
 * match case-insensitively and resolve to their canonical spelling; an extra
 * matches exactly. Unknown → null (the caller reports `component-state-unknown`).
 */
export function resolveComponentState(name: string, extras?: readonly ExtraStateDecl[]): ResolvedState | null {
  const core = coreStateOf(name);
  if (core) return { name: core.name, color: core.color, free: core.free, core: core.name, extra: false };
  const x = extras?.find((e) => e.name === name);
  const xc = x ? coreStateOf(String(x.core)) : undefined;
  if (!x || !xc) return null;
  return { name: x.name, color: x.color, free: x.free, core: xc.name, extra: true };
}

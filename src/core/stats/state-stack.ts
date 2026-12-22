// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * state-stack.ts -- the stacked state bar shared by the DES and the continuous statistics.
 *
 * Pure helpers (no React): the canonical stacking order of the component states, the
 * stack entries (label, colour, value of a row) and the ECharts series built from them.
 * Colours come from the ONE vocabulary table (rv-component-state.ts); a name the table
 * does not know gets a deterministic hash colour.
 */

import { COMPONENT_STATES, coreStateOf, resolveComponentState, type ExtraStateDecl } from '../material-flow/rv-component-state';

/** Minimum a chart row carries. */
export interface StackRowBase {
  path: string;
  name: string;
  kind: string;
}

/** One legend entry / stacked series. */
export interface StackEntry<R> {
  label: string;
  color: string;
  value: (row: R) => number;
}

/**
 * Stacking order of the core states (Working first). `DES_STATE_STACK` in the DES plugin
 * lists the same names in the same order (guarded by tests); states of the vocabulary that
 * are not in the stack (Paused, Idle) follow, then everything else.
 */
export const STATE_STACK_ORDER: readonly string[] = [
  'Working', 'Charging', 'Transport', 'Slowed', 'Setup', 'Blocked', 'Stopped', 'Empty', 'Failure',
];

/** Vocabulary colour of a state name, else a stable hue per name. */
export function stateStackColor(name: string, extras?: readonly ExtraStateDecl[]): string {
  const known = resolveComponentState(name, extras);
  if (known) return known.color;
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360}, 60%, 55%)`;
}

/** `names` in stacking order: the stack, the rest of the vocabulary, then unknown names as given. */
export function orderStateNames(names: Iterable<string>): string[] {
  const input = Array.from(new Set(names));
  const canon = (n: string) => coreStateOf(n)?.name ?? n;
  const rank = (n: string): number => {
    const c = canon(n);
    const s = STATE_STACK_ORDER.indexOf(c);
    if (s >= 0) return s;
    const v = COMPONENT_STATES.findIndex((x) => x.name === c);
    return v >= 0 ? STATE_STACK_ORDER.length + v : Number.MAX_SAFE_INTEGER;
  };
  return input
    .map((n, i) => ({ n, i, r: rank(n) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.n);
}

/** Stack entries of the given state names, ordered and coloured from the vocabulary. */
export function stateStackEntries<R>(
  names: Iterable<string>,
  value: (row: R, name: string) => number,
  extras?: readonly ExtraStateDecl[],
): StackEntry<R>[] {
  return orderStateNames(names).map((name) => ({
    label: name, color: stateStackColor(name, extras), value: (row: R) => value(row, name),
  }));
}

/** One stacked bar series per entry, in entry order. */
export function buildStackSeriesFrom<R>(entries: ReadonlyArray<StackEntry<R>>, rows: ReadonlyArray<R>) {
  return entries.map((s) => ({
    name: s.label, type: 'bar' as const, stack: 'util',
    data: rows.map((r) => +s.value(r).toFixed(1)),
    itemStyle: { color: s.color }, barMaxWidth: 28,
    emphasis: { focus: 'series' as const },
  }));
}

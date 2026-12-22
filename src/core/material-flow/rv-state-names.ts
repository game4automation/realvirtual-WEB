// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** State names and free flags shared by eager consumers; colours and resolution stay lazy. */
export const CORE_STATE_FLAGS = Object.freeze([
  { name: 'Working', free: false },
  { name: 'Charging', free: false },
  { name: 'Transport', free: false },
  { name: 'Slowed', free: false },
  { name: 'Setup', free: false },
  { name: 'Paused', free: false },
  { name: 'Blocked', free: false },
  { name: 'Empty', free: true },
  { name: 'Idle', free: true },
  { name: 'Stopped', free: true },
  { name: 'Failure', free: false },
] as const);

/** The core states. */
export const CORE_STATE_NAMES = [
  CORE_STATE_FLAGS[0].name,
  CORE_STATE_FLAGS[6].name,
  CORE_STATE_FLAGS[7].name,
  CORE_STATE_FLAGS[8].name,
  CORE_STATE_FLAGS[10].name,
  CORE_STATE_FLAGS[4].name,
  CORE_STATE_FLAGS[5].name,
  CORE_STATE_FLAGS[2].name,
  CORE_STATE_FLAGS[3].name,
  CORE_STATE_FLAGS[9].name,
  CORE_STATE_FLAGS[1].name,
] as const;

export type CoreStateName = (typeof CORE_STATE_NAMES)[number];

/** A state a component definition declares on top of the core states. */
export interface ExtraStateDecl {
  readonly name: string;
  readonly color: string;
  readonly free: boolean;
  /** The core state the comparison view aggregates this state onto. */
  readonly core: CoreStateName;
}

const CORE_NAMES_LOWER = new Set<string>(CORE_STATE_FLAGS.map((s) => s.name.toLowerCase()));

/** Whether `name` is a core state (case-insensitive). */
export function isCoreStateName(name: string): boolean {
  return CORE_NAMES_LOWER.has(name.toLowerCase());
}

/** Names whose `free` flag is set — the default free list of a statistics accumulator. */
export function freeStateNames(): string[] {
  return CORE_STATE_FLAGS.filter((s) => s.free).map((s) => s.name);
}

/** Validates the declaration of extra states; returns the problems (empty = valid). */
export function validateExtraStates(decls: readonly ExtraStateDecl[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const d of decls ?? []) {
    if (!d || typeof d.name !== 'string' || d.name === '') { out.push('extra state without a name'); continue; }
    if (isCoreStateName(d.name)) out.push(`extra state "${d.name}" repeats a core state`);
    if (seen.has(d.name)) out.push(`extra state "${d.name}" is declared twice`);
    seen.add(d.name);
    if (!isCoreStateName(String(d.core))) out.push(`extra state "${d.name}" has an unknown core "${String(d.core)}"`);
    if (typeof d.free !== 'boolean') out.push(`extra state "${d.name}" needs a boolean free flag`);
    if (typeof d.color !== 'string' || d.color === '') out.push(`extra state "${d.name}" needs a colour`);
  }
  return out;
}


// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-state-signal-schema.ts — eager half of the plan-971 `StateSignal` slot:
 * the schema declaration and the path reader. The wiring is rv-state-signal.ts
 * (lazy, loaded only when a component carries a StateSignal value).
 */

import type { FieldDescriptor } from '../engine/rv-component-registry';

/** Material-flow kinds that carry the slot (their components record a state). */
export const STATE_SIGNAL_KINDS: ReadonlySet<string> = new Set(['station', 'source', 'sink', 'conveyor']);

/** The schema field every state-recording definition gets (a text slot the controller writes). */
export const STATE_SIGNAL_FIELD: FieldDescriptor = Object.freeze({
  type: 'componentRef', signal: 'PLCOutputText',
  description: 'Signal carrying a state name (Working, Failure, ...). A non-empty value overrides the recorded state, an empty value releases it.',
}) as FieldDescriptor;

/** The stored path of a `StateSignal` reference (a plain string or a `{ path }` reference), else null. */
export function stateSignalPathOf(extras: unknown): string | null {
  const v = (extras as { StateSignal?: unknown } | null | undefined)?.StateSignal;
  if (typeof v === 'string') return v === '' ? null : v;
  const p = (v as { path?: unknown } | null | undefined)?.path;
  return typeof p === 'string' && p !== '' ? p : null;
}

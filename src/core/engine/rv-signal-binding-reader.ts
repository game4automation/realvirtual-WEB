// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Relay data and a read-only activation query; no mutable mappings, slots or manager access. */
export type TextBindingVisitor = (instance: object | null, field: string, source: string,
  target: string | undefined, role: 'control' | 'feedback' | 'unknown', isEnabled?: () => boolean) => void;

export interface SignalBindingReader {
  /** A detached reader reports -1 and visits no bindings. */
  readonly version: number;
  /** Include disabled relays whose liveness still permits transport, for derived topology caches. */
  forEachTextBinding(visit: TextBindingVisitor, includeDisabled?: boolean): void;
}

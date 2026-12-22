// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Synchronous teardown hooks only; request policy belongs to the lazy body. */
const active = new WeakMap<object, Set<() => void>>();
export function onParametricTeardown(owner: object, cancel: () => void): () => void {
  const entries = active.get(owner) ?? new Set<() => void>();
  active.set(owner, entries); entries.add(cancel);
  return () => { entries.delete(cancel); };
}
export function cancelParametricRequests(owner: object | null): void {
  if (owner) for (const cancel of active.get(owner) ?? []) cancel();
}

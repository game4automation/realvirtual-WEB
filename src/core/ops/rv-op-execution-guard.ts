// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Runtime-only lifetime of an executing op. Never serialized into history.
 * Lazy executors recheck at the mutation boundary, after loading their code. */
const guards = new WeakMap<object, () => void>();
export function setOpExecutionGuard(op: object, guard?: () => void): void {
  if (guard) guards.set(op, guard); else guards.delete(op);
}
export function checkOpExecutionGuard(op: object): void { guards.get(op)?.(); }

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-init-work.ts — async work a component's `init` started (a lazy engine
 * module: push step, replica builder) that must finish before the first tick
 * (plan-2325). The component reports it itself; the joins wait: `loadGLB`,
 * `PlacementInstancer` (stays `materializing`), the logic-gate release and
 * `whenSceneReady()`. A live change while the sim runs is joined by nothing —
 * it acts from the first tick after the module arrived. Module-global: a
 * module loads once per page.
 */

const _pending = new Set<Promise<unknown>>();
let _waiters: Array<() => void> = [];

/** Report async init work; the joins in the header wait for it. */
export function trackInitWork(work: Promise<unknown>): void {
  if (_pending.has(work)) return;
  _pending.add(work);
  const done = (): void => {
    _pending.delete(work);
    if (_pending.size > 0 || _waiters.length === 0) return;
    const waiters = _waiters;
    _waiters = [];
    for (const w of waiters) w();
  };
  work.then(done, done);
}

/** True while reported init work is still in flight. */
export function initWorkPending(): boolean {
  return _pending.size > 0;
}

/** Resolves when no init work is in flight (also work reported while waiting). Never rejects. */
export function whenInitWorkSettled(): Promise<void> {
  if (_pending.size === 0) return Promise.resolve();
  return new Promise<void>((resolve) => { _waiters.push(resolve); });
}

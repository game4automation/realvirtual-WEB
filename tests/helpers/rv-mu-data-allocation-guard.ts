// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { vi } from 'vitest';

/** Collection/formatting tripwire only; the full heap/frame NFR is measured separately. */
export function measureMUDataHotPath(run: () => void) {
  const split = vi.spyOn(String.prototype, 'split');
  const join = vi.spyOn(Array.prototype, 'join');
  let allocations = 0;
  try {
    for (const name of ['Map', 'Set', 'WeakMap', 'WeakSet'] as const) {
      vi.stubGlobal(name, new Proxy(globalThis[name], {
        construct(target, args, newTarget) {
          allocations++;
          return Reflect.construct(target, args, newTarget);
        },
      }));
    }
    allocations = 0;
    void new Map();
    const control = allocations;
    allocations = 0; split.mockClear(); join.mockClear();
    run();
    return { control, allocations, splits: split.mock.calls.length, joins: join.mock.calls.length };
  } finally {
    vi.unstubAllGlobals();
    split.mockRestore(); join.mockRestore();
  }
}

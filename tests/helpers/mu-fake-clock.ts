// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MuBroadcastClock } from '../../src/core/multiuser/rv-mu-broadcast-transport';

/** Deterministic timer seam for the BroadcastChannel transport: time moves only via advance(). */
export function muFakeClock(): MuBroadcastClock & { advance(ms: number): void; pending(): number; now(): number } {
  let now = 0, next = 1;
  const timers = new Map<number, { at: number; cb: () => void; every?: number }>();
  return {
    setTimeout: (cb, ms) => { const id = next++; timers.set(id, { at: now + ms, cb }); return id; },
    setInterval: (cb, ms) => { const id = next++; timers.set(id, { at: now + ms, cb, every: ms }); return id; },
    clearTimeout: handle => { timers.delete(handle as number); },
    clearInterval: handle => { timers.delete(handle as number); },
    pending: () => timers.size,
    now: () => now,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let id = -1, at = Infinity;
        for (const [key, t] of timers) if (t.at <= target && t.at < at) { id = key; at = t.at; }
        if (id < 0) break;
        const t = timers.get(id)!; now = t.at;
        if (t.every) t.at += t.every; else timers.delete(id);
        t.cb();
      }
      now = target;
    },
  };
}

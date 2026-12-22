// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Resolve on actual callbacks. The timeout only aborts a clock that makes no progress. */
export function tickBarrier(count: number, timeoutMs = 15_000) {
  let seen = 0;
  let finish: () => void;
  let timer: ReturnType<typeof setTimeout>;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    timer = setTimeout(() => reject(new Error(`Expected ${count} ticks, received ${seen}`)), timeoutMs);
  });
  return {
    done,
    tick() {
      if (++seen === count) { clearTimeout(timer); finish(); }
    },
    dispose() { clearTimeout(timer); },
  };
}

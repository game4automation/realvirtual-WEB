// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { vi } from 'vitest';

type Reporter = typeof import('../../src/core/engine/rv-ik-path-pause-report');

// No vi.mock: Vitest 4 can resolve an overlapping dynamic import of a mocked id to
// the unmocked original, which yields a second, ungated reporter instance. The gate
// therefore spies on the ONE real module instance that rv-ik-path's lazy import
// returns. Importing this helper never loads the reporter; loadPauseReporter() does.
let reporter: Reporter | null = null;

/** Load the real reporter once (beforeAll). Its lazy import in rv-ik-path stays async. */
export async function loadPauseReporter(): Promise<Reporter> {
  reporter ??= await import('../../src/core/engine/rv-ik-path-pause-report');
  return reporter;
}

// Not held (default): the real reporter runs untouched.
// Held: calls are queued until release(), which simulates a lazy import that has
// not finished loading yet; queued calls then reach the real reporter in order.
// The spy is removed by vi.restoreAllMocks() in afterEach.
export const pauseReportLoad = {
  started: false,
  release: () => {},
  reset(hold = false) {
    this.started = false;
    this.release = () => {};
    if (!hold) return;
    if (!reporter) throw new Error('pause-report gate: await loadPauseReporter() in beforeAll first');
    const original = reporter.updatePauseReport;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    let held = true;
    this.release = () => { held = false; release(); };
    vi.spyOn(reporter, 'updatePauseReport').mockImplementation((...args) => {
      if (!held) { original(...args); return; }
      this.started = true;
      void ready.then(() => original(...args));
    });
  },
};

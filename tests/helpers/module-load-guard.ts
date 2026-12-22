// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A test's time limit measures the behaviour under test, not the dev server.
 *
 * In a browser run every module a test body reaches for the first time is fetched and transformed
 * on demand. Alone that takes a second or two; in a full suite with six workers the same 150+
 * requests queue behind everybody else's and the body runs into its 15 s limit although nothing
 * in the product is slow (LOP #403). The cure is to do the loading before the timed body
 * ({@link warmModules} at the top level of the test file) - and this guard keeps it that way:
 * it fails a test whose body still fetched a module or a model file.
 *
 * Deterministic and independent of the machine load: it counts requests, it does not time them.
 */
import { afterEach, beforeEach, expect } from 'vitest';

/** What counts as "loading": source modules, dependencies, and model files. */
const LOADS = [/\/src\//, /\/node_modules\//, /\/tests\//, /\.glb$/];

/**
 * Loads no warm-up can take out of a body: a `new Worker(url)` fetches its script and the script's
 * own imports again for every worker (a worker has its own module map), served from the HTTP cache.
 */
const WORKER_LOADS = [
  /-worker\.ts$/,
  /\/node_modules\/vite\/dist\//, // Vite's client env, imported by every module worker
];

export interface ModuleLoadGuardOptions {
  /** Further requests a body may make (worker-side imports of this file's scenario). */
  allow?: readonly RegExp[];
}

function requestPath(entry: PerformanceEntry): string {
  try { return new URL(entry.name).pathname; } catch { return entry.name; }
}

/**
 * Register the guard for every test of the calling file: after each test, fail if its body
 * (hooks included) fetched a module or a model file that is not allowed.
 */
export function guardModuleLoadsInTestBodies(options: ModuleLoadGuardOptions = {}): void {
  const allowed = [...WORKER_LOADS, ...(options.allow ?? [])];
  let start = 0;
  beforeEach(() => {
    performance.setResourceTimingBufferSize(20_000);
    performance.clearResourceTimings();
    start = performance.now();
  });
  afterEach(() => {
    const loaded = performance.getEntriesByType('resource')
      .filter((e) => e.startTime >= start)
      .map(requestPath)
      .filter((p) => LOADS.some((r) => r.test(p)) && !allowed.some((r) => r.test(p)));
    expect(
      loaded,
      `this test body loaded ${loaded.length} module(s) or model file(s) on demand - load them before the test `
      + '(warmModules at the top level of the file), so the time limit measures the behaviour and not the dev server',
    ).toEqual([]);
  });
}

/**
 * Run `scenario` once at the top level of a test file (`await warmModules(...)`) so that every
 * module it reaches lazily is in the module map before the first timed body starts. The scenario
 * returns its own clean-up. File import has no per-test time limit, which is the point.
 */
export async function warmModules(scenario: () => Promise<(() => void | Promise<void>) | void>): Promise<void> {
  const dispose = await scenario();
  await dispose?.();
}

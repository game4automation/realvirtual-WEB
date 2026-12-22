// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { fixture, testCase } from './test-runner-fixture';
import { renderConsole } from '../src/core/testing/rv-test-report';
afterEach(() => vi.useRealTimers());
it.each([true, false])('names paused timeouts (%s)', async paused => {
  vi.useFakeTimers(); const e = fixture();
  Object.defineProperty(e.viewer, 'isSimulationPaused', { value: paused });
  const pending = e.run([testCase({ kind: 'wait', wait: { signal: 'A', value: true }, timeoutSec: 1 })]);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(1000);
  const report = await pending;
  const message = paused ? 'timeout (simulation paused)' : 'timeout';
  expect(report.cases[0].steps[0].message).toBe(message);
  expect(renderConsole(report)).toContain(`: ${message}`);
  expect([...e.listeners.values()].every(s => s.size === 0)).toBe(true);
});

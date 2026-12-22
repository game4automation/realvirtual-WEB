// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { fixture, testCase } from './test-runner-fixture';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
afterEach(() => vi.useRealTimers());
it('skips a headless macro case before any earlier steps run', async () => {
  const e = fixture(); const execute = vi.spyOn(e.registry, 'execute');
  const report = await e.run([testCase({ kind: 'check', check: { signal: 'A', value: true } }, { kind: 'macro', macro: 'M' })]);
  expect(report.cases[0]).toMatchObject({ result: 'skipped', reason: 'macro needs the editor' });
  expect(execute).not.toHaveBeenCalled();
});
it('awaits replay inside the scope and reports failing lines', async () => {
  const e = fixture();
  const replayMacro = vi.fn(async () => {
    expect(testScopeOf(e.viewer).isOpen).toBe(true);
    return { lines: [{ status: 'failed' }] };
  });
  expect((await e.run([testCase({ kind: 'macro', macro: 'M' })], { replayMacro })).cases[0].result).toBe('fail');
  expect(replayMacro).toHaveBeenCalledOnce();
});
it('forwards abort to the injected replay', async () => {
  vi.useFakeTimers(); const e = fixture(); const abort = new AbortController(); const reached = vi.fn();
  const pending = e.run([testCase({ kind: 'macro', macro: 'M' })], { signal: abort.signal,
    replayMacro: (_name, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => {
      reached(); resolve({ lines: [] });
    })),
  });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0); abort.abort(); await pending;
  expect(reached).toHaveBeenCalledOnce();
});

it.each([{ ok: false, reason: 'aborted', lines: [] }, { reason: 'document-changed', lines: [] },
  { ok: false, reason: 'partial', lines: [{ status: 'ok' }] }])('fails top-level replay failure: %o', async actual => {
  const e = fixture();
  const report = await e.run([testCase({ kind: 'macro', macro: 'M' })], { replayMacro: async () => actual });
  expect(report.cases[0].steps[0]).toMatchObject({ result: 'fail', message: actual.reason });
});

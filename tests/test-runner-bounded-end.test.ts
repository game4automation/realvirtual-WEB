// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { fixture, testCase } from './test-runner-fixture';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import { abortVariants, proveBounded, SCOPE_PROOFS } from './helpers/bounded-command-proof';
afterEach(() => vi.useRealTimers());
it.each(abortVariants(SCOPE_PROOFS))(
  '$id settles (aborted before dispatch: $before)', async ({ id, before }) => {
    vi.useFakeTimers(); const e = fixture();
    await e.registry.preload([id]);
    const token = testScopeOf(e.viewer).begin('bounded command');
    try {
      if (id === 'signal.unforce' || id === 'signal.unforceAll') {
        expect(await e.registry.execute('signal.force', { name: 'A', value: true, scope: token },
          { viewer: e.viewer, origin: 'mcp' })).toMatchObject({ ok: true });
      }
      await proveBounded(e.registry, e.viewer, id, { name: 'A', value: true, scope: token }, before);
    } finally { await testScopeOf(e.viewer).end(token); }
  },
);
it('bounds a command ignoring abort, closes scope, invalidates late effects, skips the next case', async () => {
  vi.useFakeTimers(); const e = fixture(); const next = vi.fn(); const late = vi.fn();
  e.register('broken', { enabled: () => true, run: ctx => new Promise(resolve => setTimeout(() => {
    if (ctx.isCurrent?.()) late(); resolve(null);
  }, 5000)) });
  e.register('next', { enabled: () => true, run: next });
  const pending = e.run([testCase({ kind: 'do', do: 'broken', timeoutSec: 1 }), testCase({ kind: 'do', do: 'next' })], { graceMs: 100 });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(1100);
  const report = await pending;
  expect(report.aborted).toBe('step-did-not-end');
  expect(report.cases[0]).toMatchObject({ result: 'error', reason: 'step-did-not-end', leftovers: ['late effect of broken'] });
  expect(report.cases[1]).toMatchObject({ result: 'skipped', reason: 'run-ended' });
  expect(testScopeOf(e.viewer).isOpen).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(next).not.toHaveBeenCalled(); expect(late).not.toHaveBeenCalled();
});

it.each(['cancel', 'timeout'])('bounds PLC activation ignoring abort after %s', async stop => {
  vi.useFakeTimers(); const e = fixture(); const abort = new AbortController();
  // Registry double includes pending feature activation, before a command implementation starts.
  vi.spyOn(e.registry, 'execute').mockImplementation(() => new Promise(() => {}));
  const pending = e.run([], { plcTests: true, signal: abort.signal, plcTimeoutSec: 1, graceMs: 100 });
  if (stop === 'cancel') abort.abort();
  await vi.advanceTimersByTimeAsync(stop === 'cancel' ? 100 : 1100);
  expect(await pending).toMatchObject({ aborted: 'step-did-not-end', cases: [
    { kind: 'plctest', result: 'error', reason: 'step-did-not-end' },
  ] });
});

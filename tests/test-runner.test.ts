// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { fixture, testCase } from './test-runner-fixture';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import { ensurePlcTestCommandRegistered } from '../src/core/hmi/plc-test-command';
describe('test runner', () => {
  it('reports exact queries, array paths, subsets, signals and skipped steps', async () => {
    const e = fixture();
    e.register('query', { enabled: () => true, run: () => ({ items: [{ count: 2 }], extra: true }) }, true);
    const report = await e.run([testCase(
      { kind: 'check', check: { query: 'query', expect: { items: [{ count: 2 }] } } },
      { kind: 'check', check: { query: 'query', path: 'items.0.count', value: 2 } },
      { kind: 'check', check: { signal: 'A', value: true } },
      { kind: 'check', check: { signal: 'A', value: false } },
    )]);
    expect(report.cases[0].steps.map(s => s.result)).toEqual(['pass', 'pass', 'fail', 'skipped']);
    expect(report.cases[0].steps[2]).toMatchObject({ expected: true, actual: false });
    expect(testScopeOf(e.viewer).isOpen).toBe(false);
  });
  it('releases a force after a red case', async () => {
    const e = fixture();
    const report = await e.run([testCase({ kind: 'do', do: 'signal.force', args: { name: 'A', value: true } },
      { kind: 'check', check: { signal: 'A', value: false } })]);
    expect(report.cases[0]).toMatchObject({ result: 'fail', leftovers: [] });
    expect(e.store.isForced('A')).toBe(false);
  });
  it('rejects class violations before begin or reset', async () => {
    const e = fixture(); const execute = vi.spyOn(e.registry, 'execute');
    const report = await e.run([testCase({ kind: 'do', do: 'signal.force' })], { ceiling: 'read' });
    expect(report.cases[0].reason).toBe('invalid: class-exceeds step 0');
    expect(execute).not.toHaveBeenCalled();
  });
  it('maps refusals to fail, thrown commands to error, and resets between cases only', async () => {
    const e = fixture(); const reset = vi.fn();
    e.register('sim.reset', { enabled: () => true, run: reset });
    e.register('refuse', { enabled: () => ({ reason: 'refused' }), run: () => {} });
    e.register('explode', { enabled: () => true, run: () => { throw new Error('broken'); } });
    const report = await e.run([testCase({ kind: 'do', do: 'refuse' }), testCase({ kind: 'do', do: 'explode' })], { resetBetween: true });
    expect(report.cases.map(c => c.result)).toEqual(['fail', 'error']);
    expect(reset).toHaveBeenCalledOnce();
  });
  it('skips unavailable PLC tests and maps commercial result entries with filtering', async () => {
    const e = fixture(); ensurePlcTestCommandRegistered(e.registry);
    expect((await e.run([], { plcTests: true })).cases[0].result).toBe('skipped');
    const f = fixture();
    f.register('plc.testRun', { enabled: () => true, run: () => ({ tests: [
      { path: 'cell/pass', result: 'pass' }, { path: 'other', result: 'error' },
    ] }) }, true);
    expect((await f.run([], { plcTests: true, filter: 'cell' })).cases).toMatchObject([{ name: 'cell/pass', result: 'pass' }]);
  });
});

it.each([{ filter: { toString: 1 } }, { filter: 42 }, { cases: {} }, { plcTests: 1 },
  { resetBetween: 'yes' }, { seed: Infinity }])('rejects malformed runner args without poisoning the next run: %o', async bad => {
  const e = fixture();
  await expect(e.run([testCase()], bad as never)).rejects.toThrow(/^invalid-args:/);
  expect([...e.listeners.values()].every(set => set.size === 0)).toBe(true);
  expect((await e.run([testCase()])).cases[0].result).toBe('pass');
});
it.each(['x', undefined])('overwrites caller scope %s and restores its force', async scope => {
  const e = fixture();
  const report = await e.run([testCase({ kind: 'do', do: 'signal.force', args: { name: 'A', value: true, scope } },
    { kind: 'check', check: { signal: 'A', value: true } })]);
  expect(report.cases[0]).toMatchObject({ result: 'pass', leftovers: [] });
  expect(e.store.isForced('A')).toBe(false);
});

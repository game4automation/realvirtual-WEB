// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import { fixture, testCase } from './test-runner-fixture';
afterEach(() => vi.useRealTimers());
it('aborts a wait, releases subscriptions, and refuses a concurrent run', async () => {
  vi.useFakeTimers(); const e = fixture(); const abort = new AbortController();
  const released = vi.fn();
  const original = e.store.subscribe.bind(e.store);
  const subscribe = vi.spyOn(e.store, 'subscribe').mockImplementation((name, cb) => {
    const off = original(name, cb); return () => { released(); off(); };
  });
  const pending = e.run([testCase({ kind: 'wait', wait: { signal: 'A', value: true } })], { signal: abort.signal });
  await expect(e.run([])).rejects.toThrow(/^run-active/);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  expect(subscribe).toHaveBeenCalledOnce();
  abort.abort();
  expect((await pending).cases[0].steps[0]).toMatchObject({ result: 'error', message: 'aborted' });
  expect(released).toHaveBeenCalledOnce();
  expect([...e.listeners.values()].every(s => s.size === 0)).toBe(true);
});
it('drains a cancellable command before reverting and starting another case', async () => {
  vi.useFakeTimers(); const e = fixture(); const events: string[] = [];
  e.register('slow', { enabled: () => true, run: (ctx, args) => new Promise(resolve => {
    testScopeOf(e.viewer).book((args as { scope: string }).scope, { description: 'mutation',
      stillMine: () => true, revert: () => { events.push('revert'); } });
    ctx.signal!.addEventListener('abort', () => setTimeout(() => { events.push('ended'); resolve(null); }, 100));
  }) }, false, true, { scope: 'string' });
  e.register('next', { enabled: () => true, run: () => { events.push('next'); } });
  const pending = e.run([testCase({ kind: 'do', do: 'slow', timeoutSec: 1 }), testCase({ kind: 'do', do: 'next' })]);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(1100); await pending;
  expect(events).toEqual(['ended', 'revert', 'next']);
});
it('rejects unbounded commands before opening a scope', async () => {
  const e = fixture(); e.register('unbounded', { enabled: () => true, run: () => {} }, false, false);
  const execute = vi.spyOn(e.registry, 'execute');
  expect((await e.run([testCase({ kind: 'do', do: 'unbounded' })])).cases[0].reason).toBe('invalid: unbounded-command step 0');
  expect(execute).not.toHaveBeenCalled();
});

it.each(['clear', 'root'])('invalidates unchanged document id on model %s', async change => {
  vi.useFakeTimers(); const e = fixture(); const next = vi.fn();
  let current: (() => boolean) | undefined;
  e.register('slow', { enabled: () => true, run: ctx => new Promise(resolve => {
    current = ctx.isCurrent;
    ctx.signal!.addEventListener('abort', () => resolve(null), { once: true });
  }) });
  e.register('next', { enabled: () => true, run: next });
  const pending = e.run([testCase({ kind: 'do', do: 'slow' }), testCase({ kind: 'do', do: 'next' })]);
  await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0);
  expect(current?.()).toBe(true);
  if (change === 'root') Object.assign(e.viewer, { currentModelRoot: {} });
  for (const cb of [...e.listeners.get(change === 'clear' ? 'model-cleared' : 'model-loaded')!]) cb();
  expect(current?.()).toBe(false);
  const report = await pending;
  expect(report.aborted).toBe('model-changed');
  expect(report.cases[1]).toMatchObject({ result: 'skipped', reason: 'run-ended' });
  expect(next).not.toHaveBeenCalled();
});

it.each([false, true])('waits for model-clear rollback and reports its real result (failure: %s)', async fails => {
  vi.useFakeTimers(); const e = fixture();
  let finish!: () => void;
  const rollback = new Promise<void>(resolve => { finish = resolve; });
  const scope = testScopeOf(e.viewer);
  e.register('slow', { enabled: () => true, run: (ctx, args) => new Promise(resolve => {
    scope.book((args as { scope: string }).scope, { description: 'mutation', stillMine: () => true,
      revert: async () => { await rollback; if (fails) throw new Error('rollback failed'); } });
    ctx.signal!.addEventListener('abort', () => resolve(null), { once: true });
  }) }, false, true, { scope: 'string' });
  const pending = e.run([testCase({ kind: 'do', do: 'slow' })]);
  await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0);
  for (const cb of [...e.listeners.get('model-cleared')!]) cb();
  await vi.advanceTimersByTimeAsync(20);
  expect(scope.isClosing).toBe(true);
  expect(scope.lastEnd).toBeNull();
  await expect(e.run([])).rejects.toThrow(/^run-active/);
  finish();
  await vi.advanceTimersByTimeAsync(10);
  const report = await pending;
  expect(report.aborted).toBe('model-changed');
  expect(report.cases[0].leftovers).toEqual(fails ? ['mutation: revert failed: rollback failed'] : []);
  expect(scope.lastEnd?.reverted).toEqual(fails ? [] : ['mutation']);
  await expect(e.run([])).resolves.toMatchObject({ cases: [] });
});

it('bounds an unfinished model-clear rollback by the cleanup grace', async () => {
  vi.useFakeTimers(); const e = fixture();
  let finish!: () => void;
  const rollback = new Promise<void>(resolve => { finish = resolve; });
  e.register('slow', { enabled: () => true, run: (ctx, args) => new Promise(resolve => {
    testScopeOf(e.viewer).book((args as { scope: string }).scope, {
      description: 'mutation', stillMine: () => true, revert: () => rollback,
    });
    ctx.signal!.addEventListener('abort', () => resolve(null), { once: true });
  }) }, false, true, { scope: 'string' });
  const pending = e.run([testCase({ kind: 'do', do: 'slow' })], { graceMs: 25 });
  await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0);
  for (const cb of [...e.listeners.get('model-cleared')!]) cb();
  await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(24);
  await expect(e.run([])).rejects.toThrow(/^run-active/);
  await vi.advanceTimersByTimeAsync(1);
  expect((await pending).cases[0]).toMatchObject({ result: 'error', leftovers: ['scope rollback still running'] });
  await expect(e.run([])).resolves.toMatchObject({ cases: [] });
  finish(); await vi.advanceTimersByTimeAsync(0);
});

it.each(['timeout', 'model-changed', 'caller-cancelled'])('preserves cooperative PLC abort reason %s', async reason => {
  vi.useFakeTimers(); const e = fixture(); const abort = new AbortController();
  e.register('plc.testRun', { enabled: () => true, run: ctx => new Promise((_, reject) => {
    ctx.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }) }, true);
  const pending = e.run([], { plcTests: true, plcTimeoutSec: 1, signal: abort.signal });
  await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0);
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(1000);
  else if (reason === 'model-changed') {
    for (const cb of [...e.listeners.get('model-cleared')!]) cb();
  } else abort.abort(reason);
  const report = await pending;
  expect(report.aborted).toBe(reason);
  expect(report.cases[0]).toMatchObject({ kind: 'plctest', result: 'error', reason });
});

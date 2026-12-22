// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { createServiceTests } from '../src/core/testing/service-tests';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';

function setup(pageSize = 5) {
  const registry = new CommandRegistry();
  let finish!: (value: { ok: true; value: unknown }) => void;
  let fail!: (reason: Error) => void;
  let signal: AbortSignal | undefined;
  const execute = vi.spyOn(registry, 'execute').mockImplementation((_id, _args, context) => {
    signal = context.signal;
    return new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  });
  const store = createServiceTests({} as RVViewer, { registry, pageSize, now: () => 0 });
  return { store, registry, execute, finish: (value: unknown) => finish({ ok: true, value }),
    fail: (reason: Error) => fail(reason), signal: () => signal };
}
const start = { action: 'start', runId: 'test-12345', cases: [{ name: 'read', timeoutSec: 10, steps: [{ wait: { simSeconds: 1 } }] }] };
async function readReport(store: ReturnType<typeof createServiceTests>, jobId: string, pageSize = 5) {
  const status = await store.handle({ action: 'status', jobId }) as { pages: number };
  const pages: string[] = [];
  for (let page = 0; page < status.pages; page++) {
    const result = await store.handle({ action: 'report', jobId, page }) as { data: string };
    expect(result.data.length).toBeLessThanOrEqual(pageSize);
    expect(result.data).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    pages.push(result.data);
  }
  return pages.join('');
}
async function waitForState(store: ReturnType<typeof createServiceTests>, jobId: string, state: string) {
  await vi.waitFor(async () => expect(await store.handle({ action: 'status', jobId })).toMatchObject({ state }));
}
describe('service.tests job protocol', () => {
  it('retains earlier reports and makes retries idempotent even during another run', async () => {
    const t = setup();
    const report = { console: 'report A' };
    await t.store.handle(start);
    t.finish(report);
    await waitForState(t.store, start.runId, 'done');
    const second = { ...start, runId: 'second-123' };
    await t.store.handle(second);
    expect(await t.store.handle(start)).toMatchObject({ state: 'done' });
    expect(await readReport(t.store, start.runId)).toBe(JSON.stringify(report));
    t.finish({ console: 'report B' });
    await waitForState(t.store, second.runId, 'done');
    expect(await readReport(t.store, start.runId)).toBe(JSON.stringify(report));
    expect(await t.store.handle(start)).toMatchObject({ state: 'done' });
    expect(t.execute).toHaveBeenCalledTimes(2);
  });
  it('keeps the last eight finished jobs plus the running job, evicting oldest first', async () => {
    const t = setup();
    for (let index = 0; index < 11; index++) {
      const runId = `test-run-${index}`;
      await t.store.handle({ ...start, runId });
      expect(await t.store.handle({ ...start, runId })).toMatchObject({ state: 'running' });
      expect(t.execute).toHaveBeenCalledTimes(index + 1);
      await expect(t.store.handle({ ...start, runId: 'overlap-123' })).rejects.toThrow('run-active');
      for (let retained = Math.max(0, index - 8); retained < index; retained++) {
        expect(await readReport(t.store, `test-run-${retained}`)).toBe(JSON.stringify({ index: retained }));
      }
      t.finish({ index });
      await waitForState(t.store, runId, 'done');
      if (index >= 8) {
        const evicted = `test-run-${index - 8}`;
        expect(await t.store.handle({ action: 'status', jobId: evicted })).toMatchObject({ state: 'unknown' });
        expect(await t.store.handle({ action: 'cancel', jobId: evicted })).toMatchObject({ state: 'unknown' });
        await expect(t.store.handle({ action: 'report', jobId: evicted, page: 0 })).rejects.toThrow('report-not-ready');
      }
    }
  });
  it('rejects retry of an executed id after report eviction', async () => {
    const t = setup();
    for (let index = 0; index < 9; index++) {
      const runId = `executed-${index}`;
      await t.store.handle({ ...start, runId });
      t.finish({ cases: [] });
      await waitForState(t.store, runId, 'done');
    }
    expect(await t.store.handle({ action: 'status', jobId: 'executed-0' })).toMatchObject({ state: 'unknown' });
    await expect(t.store.handle({ ...start, runId: 'executed-0' })).rejects.toThrow('run-id-used');
    expect(t.execute).toHaveBeenCalledTimes(9);
  });

  it('keeps partial reports cancelled and rejects cancelled jobs without pages', async () => {
    for (const hasReport of [true, false]) {
      const t = setup();
      await t.store.handle(start);
      await t.store.handle({ action: 'cancel', jobId: start.runId });
      expect(t.signal()?.aborted).toBe(true);
      if (hasReport) t.finish({ aborted: true, results: [] });
      else t.fail(new Error('aborted without report'));
      await waitForState(t.store, start.runId, 'cancelled');
      if (hasReport) expect(JSON.parse(await readReport(t.store, start.runId))).toEqual({ aborted: true, results: [] });
      else await expect(t.store.handle({ action: 'report', jobId: start.runId, page: 0 })).rejects.toThrow('report-not-ready');
      expect(await t.store.handle(start)).toMatchObject({ state: 'cancelled' });
      expect(t.execute).toHaveBeenCalledTimes(1);
    }
  });
  it.each([2, 3, 5, 200_000])('preserves exact JSON across Unicode boundaries at page size %i', async pageSize => {
    // Place each sequence across a boundary, including the smallest allowed pages.
    const prefixLength = JSON.stringify({ text: '' }).indexOf('"}');
    const padding = (pageSize - 1 - prefixLength % pageSize + pageSize) % pageSize;
    for (const sequence of ['\u{1F600}e\u0301\u{1F600}', 'e\u0301\u{1F600}']) {
      const report = { text: 'x'.repeat(padding) + sequence };
      const t = setup(pageSize);
      await t.store.handle(start);
      t.finish(report);
      await waitForState(t.store, start.runId, 'done');
      expect(await readReport(t.store, start.runId, pageSize)).toBe(JSON.stringify(report));
    }
  });
  it.each([0, 1, 1.5, 200_001])('rejects invalid page size %i', pageSize => {
    expect(() => setup(pageSize)).toThrow('invalid-page-size');
  });
  it('starts once, refuses overlap, and pages the exact normalized report', async () => {
    const t = setup();
    expect(await t.store.handle(start)).toEqual({ jobId: start.runId, state: 'running' });
    expect(await t.store.handle(start)).toMatchObject({ state: 'running' });
    await expect(t.store.handle({ ...start, runId: 'other-1234' })).rejects.toThrow('run-active');
    expect(t.execute).toHaveBeenCalledTimes(1);
    const report = { console: 'long console text', results: [], unicode: 'ä😀' };
    t.finish(report);
    await vi.waitFor(async () => expect(await t.store.handle({ action: 'status', jobId: start.runId })).toMatchObject({ state: 'done' }));
    const status = await t.store.handle({ action: 'status', jobId: start.runId }) as { pages: number };
    let json = '';
    for (let page = 0; page < status.pages; page++) {
      const result = await t.store.handle({ action: 'report', jobId: start.runId, page }) as { data: string };
      expect(result.data.length).toBeLessThanOrEqual(5);
      json += result.data;
    }
    expect(json).toBe(JSON.stringify(report));
  });
  it('reports unknown and aborts cooperatively on cancel and disposal', async () => {
    for (const dispose of [false, true]) {
      const t = setup();
      expect(await t.store.handle({ action: 'status', jobId: 'unknown-123' })).toMatchObject({ state: 'unknown' });
      await t.store.handle(start);
      if (dispose) t.store.dispose();
      else await t.store.handle({ action: 'cancel', jobId: start.runId });
      expect(t.signal()?.aborted).toBe(true);
      t.finish({});
      if (!dispose) await vi.waitFor(async () => expect(await t.store.handle({ action: 'status', jobId: start.runId })).toMatchObject({ state: 'cancelled' }));
    }
  });
  it('names the invalid case and reason without retaining a job', async () => {
    const t = setup();
    await expect(t.store.handle({ ...start, cases: [start.cases[0], { ...start.cases[0], timeoutSec: 0 }] }))
      .rejects.toThrow('invalid-args: case 1: Expected a finite positive number of seconds.');
    expect(t.execute).not.toHaveBeenCalled();
    expect(await t.store.handle({ action: 'status', jobId: start.runId })).toMatchObject({ state: 'unknown' });
    expect(await t.store.handle(start)).toEqual({ jobId: start.runId, state: 'running' });
    expect(t.execute).toHaveBeenCalledTimes(1);
    t.finish({});
  });
  it('refuses macros before dispatch', async () => {
    const t = setup();
    await expect(t.store.handle({ ...start, cases: [{ name: 'macro', timeoutSec: 10, steps: [{ macro: 'unsafe' }] }] })).rejects.toThrow('class-above-service-ceiling');
    expect(t.execute).not.toHaveBeenCalled();
  });
  it('refuses file commands before dispatch', async () => {
    const t = setup();
    t.registry.register({ id: 'document.create', label: 'Create', readOnly: false, scope: 'none',
      available: true, unavailableReason: 'unavailable', argsSchema: {},
      impl: async () => ({ enabled: () => true, run: () => {} }) });
    await expect(t.store.handle({ ...start, cases: [{ name: 'file', timeoutSec: 10, steps: [{ do: 'document.create' }] }] }))
      .rejects.toThrow('class-above-service-ceiling: file');
    expect(t.execute).not.toHaveBeenCalled();
  });
  it('retains registry refusals and throws as failed status', async () => {
    for (const throws of [false, true]) {
      const t = setup();
      if (throws) t.execute.mockRejectedValueOnce(new Error('runner-error'));
      else t.execute.mockResolvedValueOnce({ ok: false, reason: 'runner-refused', kind: 'disabled' });
      await t.store.handle(start);
      await vi.waitFor(async () => expect(await t.store.handle({ action: 'status', jobId: start.runId }))
        .toMatchObject({ state: 'failed', error: throws ? 'runner-error' : 'runner-refused' }));
      await expect(t.store.handle({ action: 'report', jobId: start.runId, page: 0 })).rejects.toThrow('report-not-ready');
    }
  });
  it.each([
    { ...start, runId: 'bad' }, { ...start, cases: ['bad'] }, { ...start, seed: 1.5 },
    { ...start, filter: false }, { ...start, resetBetween: 'true' }, { ...start, extra: true },
    { action: 'report', jobId: start.runId, page: -1 },
  ])('strictly rejects malformed arguments %#', async args => {
    await expect(setup().store.handle(args)).rejects.toThrow('invalid-args:');
  });
});

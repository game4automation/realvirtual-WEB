// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { fixture } from './test-runner-fixture';
import { ensureTestCommandsRegistered } from '../src/core/testing/test-commands-bootstrap';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import type { TestRunReport } from '../src/core/testing/rv-test-report';
afterEach(() => setActiveAssetContext(null));
async function setup() {
  setActiveAssetContext(null);
  const f = fixture();
  ensureTestCommandsRegistered(f.registry);
  await f.registry.preload(['test.run', 'test.list', 'signal.force']);
  const execute = (id: string, args: unknown, signal?: AbortSignal) =>
    f.registry.execute(id, args, { viewer: f.viewer, origin: 'mcp', signal });
  return { ...f, execute };
}
const inline = { name: 'force and check', timeoutSec: 60, steps: [
  { do: 'signal.force', args: { name: 'A', value: true } },
  { check: { signal: 'A', value: true } },
] };
describe('test commands through the registry', () => {
  it('runs inline cases and JSON strings, reports totals, and restores the force', async () => {
    const f = await setup();
    const answer = await f.execute('test.run', { cases: [inline, JSON.stringify(inline)] });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const report = answer.value as TestRunReport & { console: string };
    expect(report.totals).toEqual({ pass: 2, fail: 0, error: 0, skipped: 0 });
    expect(report.console).toContain('pass force and check');
    expect(f.store.get('A')).toBe(false);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });
  it('refuses invalid cases with all loader errors and nothing to run', async () => {
    const f = await setup();
    expect(await f.execute('test.run', { cases: [] })).toMatchObject({ ok: false, reason: 'nothing to run' });
    expect(await f.execute('test.run', { cases: [{ name: 'bad', steps: [{ nonsense: true }] }] }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('case 0:'), details: { errors: expect.any(Array) } });
  });
  it('refuses a concurrent run and propagates cancellation to the active command', async () => {
    const f = await setup();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let aborted = false;
    f.register('sim.block', { enabled: () => true, run: ctx => new Promise<void>(resolve => {
      const stop = () => { aborted = true; resolve(); };
      ctx.signal!.addEventListener('abort', stop, { once: true });
      entered();
    }) });
    const controller = new AbortController();
    const first = f.execute('test.run', { cases: [{ name: 'blocking', timeoutSec: 60, steps: [{ do: 'sim.block' }] }] }, controller.signal);
    await started;
    expect(await f.execute('test.run', { cases: [inline] })).toMatchObject({ ok: false, reason: expect.stringMatching(/^run-active/) });
    controller.abort();
    const answer = await first;
    expect(aborted).toBe(true);
    expect(answer).toMatchObject({ ok: true, value: { totals: { error: 1 } } });
    expect(await f.execute('test.run', { cases: [inline] })).toMatchObject({ ok: true, value: { totals: { pass: 1 } } });
  });
  it('lists valid and invalid cases, classes and reserved discovery arrays', async () => {
    const f = await setup();
    expect(await f.execute('test.list', { cases: [inline, '{broken'] })).toMatchObject({ ok: true, value: {
      cases: [{ index: 0, name: inline.name, valid: true, steps: 2, classes: ['signal'] },
        { index: 1, valid: false, steps: 0, errors: expect.any(Array), classes: [] }], plcTests: [], macros: [],
    } });
  });
  it('skips a macro case before executing any action in a headless viewer', async () => {
    const f = await setup();
    expect(await f.execute('test.run', { cases: [{ name: 'editor only', timeoutSec: 60, steps: [
      { do: 'signal.force', args: { name: 'A', value: true } }, { macro: 'missing' },
    ] }] })).toMatchObject({ ok: true, value: { totals: { skipped: 1 },
      cases: [{ reason: 'macro needs the editor', steps: [] }] } });
    expect(f.store.get('A')).toBe(false);
  });
});

it.each([{ filter: { toString: 1 } }, { filter: 42 }, { cases: {} }, { plcTests: 1 },
  { resetBetween: 'yes' }, { seed: Infinity }])('refuses malformed command args: %o', async bad => {
  const e = await setup();
  expect(await e.execute('test.run', { cases: [inline], ...bad })).toMatchObject({
    ok: false, kind: 'disabled', reason: expect.stringMatching(/^invalid-args:/),
  });
  expect(await e.execute('test.run', { cases: [inline] })).toMatchObject({ ok: true, value: { totals: { pass: 1 } } });
});

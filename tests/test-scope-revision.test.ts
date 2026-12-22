// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { ensureTestScopeCommandsRegistered, TEST_SCOPE_COMMAND_IDS } from '../src/core/testing/test-scope-command-descriptors';
import { testScopeOf } from '../src/core/testing/rv-test-scope';

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const store = new SignalStore();
  store.register('S', 'S', false, 'PLCInputBool');
  const viewer = { signalStore: store, on: () => () => {} } as unknown as RVViewer;
  const scope = testScopeOf(viewer);
  const registry = new CommandRegistry();
  ensureTestScopeCommandsRegistered(registry);
  await registry.preload(TEST_SCOPE_COMMAND_IDS);
  const events: unknown[] = [];
  registry.onExecuted(event => events.push(event));
  const run = (id: string, args: unknown) => registry.execute(id, args, { origin: 'mcp', viewer });
  const token = scope.begin('Revision');
  return { store, scope, registry, events, run, token };
}

describe('test scope force revision ownership', () => {
  it.each(['equal', 'away-and-back', 'unscoped'] as const)('preserves foreign %s forces as leftovers', async mode => {
    const e = await setup();
    expect(await e.run('signal.force', { name: 'S', value: true, scope: e.token })).toMatchObject({ ok: true });
    if (mode === 'away-and-back') e.store.forceSignal('S', false);
    if (mode === 'unscoped') await e.run('signal.force', { name: 'S', value: true });
    else e.store.forceSignal('S', true);
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: [], leftovers: [
      { description: 'signal.force S', reason: 'changed by another writer' },
    ] });
    expect(e.store.getForcedValue('S')).toBe(true);
    expect(JSON.stringify(e.events)).not.toContain(e.token);
  });

  it('books nothing for a caller without scope', async () => {
    const e = await setup();
    expect(await e.run('signal.force', { name: 'S', value: true })).toMatchObject({ ok: true, value: { booked: false } });
    expect(await e.scope.end(e.token)).toMatchObject({ reverted: [], leftovers: [] });
    expect(e.store.isForced('S')).toBe(true);
  });

  it('refuses invalid tokens without executing and redacts every event', async () => {
    const e = await setup();
    const spy = vi.spyOn(e.store, 'forceSignal');
    const foreign = 'foreign-secret-token';
    for (const scope of [foreign, null, 42]) {
      for (const id of ['signal.force', 'signal.unforce', 'signal.unforceAll']) {
        const result = await e.run(id, { name: 'S', value: true, scope });
        expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('scope token') });
        expect(JSON.stringify(result)).not.toContain(foreign);
      }
    }
    expect(spy).not.toHaveBeenCalled();
    await e.run('signal.force', { name: 'S', value: true, scope: e.token });
    await e.run('signal.unforce', { name: 'S', scope: e.token });
    await e.run('signal.unforceAll', { scope: e.token });
    await e.scope.end(e.token);
    expect(await e.run('signal.force', { name: 'S', value: true, scope: e.token })).toMatchObject({ ok: false });
    expect(JSON.stringify(e.events)).not.toContain(e.token);
    expect(JSON.stringify(e.events)).not.toContain(foreign);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { TestStep } from '../src/core/testing/rv-test-case';
import { validateTestCaseCommands } from '../src/core/testing/rv-test-case-policy';
import { ensureTestCommandsRegistered } from '../src/core/testing/test-commands-bootstrap';
import { TEST_BOUNDED_COMMANDS } from '../src/core/testing/test-bounded-commands';

function setup() {
  const registry = new CommandRegistry();
  ensureTestCommandsRegistered(registry);
  const register = (id: string, readOnly = false, cancellable = false) => registry.register({
    id, label: id, readOnly, cancellable, scope: 'none', available: true,
    unavailableReason: 'Unavailable', argsSchema: {}, impl: async () => null,
  });
  register('operatorPanel.press');
  register('custom.unlisted');
  register('custom.cancellable', false, true);
  register('custom.query', true);
  return { registry, validate: (steps: TestStep[], ceiling: 'signal' | 'sim' | 'destructive' = 'signal', macroAllowed = false) =>
    validateTestCaseCommands({ name: 'Policy', timeoutSec: 60, steps }, { registry, ceiling, macroAllowed }) };
}

describe('test case command policy', () => {
  it('resolves every bounded id from real descriptors and accepts it at signal ceiling', async () => {
    const { registry, validate } = setup();
    const { ensureSimCommandsRegistered } = await import('../src/plugins/sim-controller/sim-commands');
    const { ensureMuCommandsRegistered } = await import('../src/plugins/mu-interaction-plugin');
    ensureSimCommandsRegistered(registry);
    ensureMuCommandsRegistered(registry);
    expect(new Set(TEST_BOUNDED_COMMANDS).size).toBe(TEST_BOUNDED_COMMANDS.length);
    for (const id of TEST_BOUNDED_COMMANDS) {
      expect(registry.get(id), id).toBeDefined();
      expect(await validate([{ kind: 'do', do: id }]), id).toEqual([]);
    }
  });

  it('rejects an unknown command with its step and JSON pointer', async () => {
    expect(await setup().validate([{ kind: 'do', do: 'missing.command' }])).toMatchObject([
      { code: 'unknown-command', stepIndex: 0, path: '/steps/0/do' },
    ]);
  });

  it.each(['operatorPanel.press', 'custom.unlisted'])('rejects unbounded %s', async id => {
    expect(await setup().validate([{ kind: 'do', do: id }])).toMatchObject([{ code: 'unbounded-command' }]);
    expect(TEST_BOUNDED_COMMANDS).not.toContain(id);
  });

  it('accepts cancellable commands and bounded test interventions at signal ceiling', async () => {
    expect(await setup().validate([
      { kind: 'do', do: 'sim.waitTime', args: { simSeconds: 1 } },
      { kind: 'do', do: 'signal.force', args: { name: 'A', value: true } },
      { kind: 'do', do: 'test.fault.set', args: { target: 'B', type: 'StuckTrue' } },
      { kind: 'do', do: 'custom.cancellable' },
    ])).toEqual([]);
  });

  it('rejects signal force at sim ceiling', async () => {
    expect(await setup().validate([{ kind: 'do', do: 'signal.force' }], 'sim')).toMatchObject([{ code: 'class-exceeds' }]);
  });

  it('requires both macro permission and destructive ceiling', async () => {
    const { validate } = setup();
    const steps: TestStep[] = [{ kind: 'macro', macro: 'Example' }];
    expect(await validate(steps, 'destructive', false)).toMatchObject([{ code: 'class-exceeds' }]);
    expect(await validate(steps, 'signal', true)).toMatchObject([{ code: 'class-exceeds' }]);
    expect(await validate(steps, 'destructive', true)).toEqual([]);
  });

  it.each(['signal.force', 'missing.query'])('refuses non-readonly query %s', async query => {
    expect(await setup().validate([{ kind: 'check', check: { query } }])).toMatchObject([
      { code: 'query-not-readonly', path: '/steps/0/check/query' },
    ]);
  });

  it('accepts read queries, signal checks and both wait forms', async () => {
    expect(await setup().validate([
      { kind: 'check', check: { query: 'custom.query' } },
      { kind: 'check', check: { signal: 'A', value: true } },
      { kind: 'wait', wait: { signal: 'A', value: true } },
      { kind: 'wait', wait: { simSeconds: 1 } },
    ])).toEqual([]);
  });
});

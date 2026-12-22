// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { SignalStore } from '../src/core/engine/rv-signal-store';

describe('test command bootstrap without MCP bridge', () => {
  it.each(['sim.waitFor', 'sim.waitTime'])('%s forwards cancellation and releases subscriptions', async id => {
    const { ensureTestCommandsRegistered } = await import('../src/core/testing/test-commands-bootstrap');
    const registry = new CommandRegistry();
    ensureTestCommandsRegistered(registry);
    const store = new SignalStore();
    store.register('A', 'A', false, 'PLCInputBool');
    const listeners = new Set<() => void>();
    const viewer = { signalStore: store, on: (_event: string, cb: () => void) => {
      listeners.add(cb); return () => { listeners.delete(cb); };
    } } as unknown as RVViewer;
    const controller = new AbortController();
    const impl = await registry.get(id)!.impl();
    const pending = impl!.run({ viewer, signal: controller.signal } as CommandContext,
      id === 'sim.waitFor' ? { signal: 'A', value: true } : { simSeconds: 1 });
    controller.abort();
    expect(await pending).toMatchObject({ met: false, reason: 'aborted' });
    expect(listeners.size).toBe(0);
  });

  it('registers exactly the core descriptors and is idempotent per registry', async () => {
    const { ensureTestCommandsRegistered } = await import('../src/core/testing/test-commands-bootstrap');
    const expected = [
      'test.scope.begin', 'test.scope.end', 'test.scope.status',
      'signal.force', 'signal.unforce', 'signal.unforceAll',
      'test.fault.set', 'test.fault.clear', 'sim.waitFor', 'sim.waitTime',
      'plc.testRun', 'test.run', 'test.list',
    ].sort();
    for (const registry of [new CommandRegistry(), new CommandRegistry()]) {
      ensureTestCommandsRegistered(registry);
      const descriptors = [...registry.list()];
      expect(descriptors.map(d => d.id).sort()).toEqual(expected);
      ensureTestCommandsRegistered(registry);
      expect(registry.list()).toEqual(descriptors);
      for (const descriptor of descriptors) expect(registry.get(descriptor.id)).toBe(descriptor);
      expect(registry.get('test.run')).toMatchObject({
        scope: 'none', readOnly: false, cancellable: true, timeoutMs: 600000,
        argsSchema: { cases: 'object[]', filter: 'string', plcTests: 'boolean', seed: 'number', resetBetween: 'boolean' },
      });
      expect(registry.get('test.list')).toMatchObject({ readOnly: true, argsSchema: { cases: 'object[]' } });
      expect(registry.get('sim.waitFor')?.cancellable).toBe(true);
      expect(registry.get('sim.waitTime')?.cancellable).toBe(true);
    }
  });
});

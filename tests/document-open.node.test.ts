// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { nextDocumentOpenId, completeDocumentOpen, runDocumentOpen } from '../src/core/engine/rv-document-open';
import { defineWebStartLayoutFeature } from '../src/features/web-start-layout.register';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';

describe('logical document opens', () => {
  it('increments on explicit opens and keeps the id for internal reloads', () => {
    expect(nextDocumentOpenId(0)).toBe(1);
    expect(nextDocumentOpenId(1, true)).toBe(1);
    expect(nextDocumentOpenId(1)).toBe(2);
  });
  it('emits once and ignores superseded completions', () => {
    const emit = vi.fn();
    expect(completeDocumentOpen(1, 2, 0, emit)).toBe(0);
    expect(emit).not.toHaveBeenCalled();
    expect(completeDocumentOpen(2, 2, 0, emit)).toBe(2);
    expect(completeDocumentOpen(2, 2, 2, emit)).toBe(2);
    expect(emit).toHaveBeenCalledExactlyOnceWith({ openId: 2 });
  });
  it('declares the component feature without loading its body', () => {
    const features = new FeatureLoader(null);
    defineWebStartLayoutFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: 'web-start-layout', origin: 'core', activation: ['component:WebStartLayout'], state: 'declared',
    }]);
  });
  it('bootstraps non-recordable lazy commands through the panel command chain', () => {
    const registry = new CommandRegistry();
    ensureUiPanelCommandsRegistered(registry);
    ensureUiPanelCommandsRegistered(registry);
    expect(registry.get('layout.apply')).toMatchObject({ macro: false, scope: 'none', argsSchema: { path: 'string' } });
    expect(registry.get('layout.capture')).toMatchObject({ macro: false, toolClass: 'edit', argsSchema: { path: 'string', parts: 'string[]' } });
  });
});

it('keeps nested loads in their context and completes only the winning concurrent open', async () => {
  let id = 0;
  const emitted: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const common = { begin: () => ++id, current: () => id, complete: (value: number) => { emitted.push(value); } };
  const a = runDocumentOpen({ ...common, load: async context => {
    const nested = runDocumentOpen({ ...common, context, load: async inner => { expect(inner).toBe(context); } });
    await nested;
    await gate;
  } });
  await runDocumentOpen({ ...common, load: async () => {} });
  release(); await a;
  expect(id).toBe(2);
  expect(emitted).toEqual([2]);
});

it.each(['generation', 'root', 'abort'] as const)('refuses delayed scope-none dispatch after %s changes', async change => {
  const registry = new CommandRegistry();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const run = vi.fn();
  registry.register({ id: 'delayed', label: 'Delayed', scope: 'none', readOnly: false,
    available: true, unavailableReason: '', argsSchema: {},
    impl: async () => { await gate; return { enabled: () => true, run }; } });
  const viewer = { documentOpenId: 1, currentModelRoot: {} };
  const controller = new AbortController();
  const pending = registry.execute('delayed', {}, { viewer: viewer as any, origin: 'ui', signal: controller.signal });
  if (change === 'generation') viewer.documentOpenId++;
  if (change === 'root') viewer.currentModelRoot = {};
  if (change === 'abort') controller.abort();
  release();
  expect(await pending).toMatchObject({ ok: false, kind: 'stale' });
  expect(run).not.toHaveBeenCalled();
});

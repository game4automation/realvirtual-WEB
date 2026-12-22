// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { releaseInspectorDraft, setupInspectorRuleClock } from './helpers/inspector-rule-setup';
const state = vi.hoisted(() => {
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  return { load: vi.fn(), started, notify,
    attempts: [] as Promise<unknown>[], groups: null as Promise<unknown> | null };
});
vi.mock('../src/core/hmi/rv-inspector-adapters', async importOriginal => {
  const original = await importOriginal<typeof import('../src/core/hmi/rv-inspector-adapters')>();
  state.load.mockImplementationOnce(() => {
    const attempt = Promise.reject(new Error('Adapter chunk unavailable'));
    state.attempts.push(attempt); state.notify();
    return attempt;
  }).mockImplementation(() => {
    const attempt = original.loadRuleAdapters();
    state.attempts.push(attempt);
    return attempt;
  });
  return { ...original, loadRuleAdapters: state.load,
    watchSection: (...[root, rules, groups, loadGroups, refresh]: Parameters<typeof original.watchSection>) =>
      original.watchSection(root, rules, groups, () => state.groups = loadGroups(), refresh, state.load) };
});
import { ComponentSection } from '../src/core/hmi/rv-component-section';
setupInspectorRuleClock();
afterEach(() => { setActiveEditTarget(null); });

it('retries a rejected adapter load on the next rule commit attempt', async () => {
  registerComponentSchema('BlockageBudget', loadSchemaFromSpec('BlockageBudget'));
  setActiveEditTarget({ available: true, persistsTo: 'variant', setField() {}, unsetField() {},
    withTransaction: async (_label, fn) => fn() });
  const commit = vi.fn();
  render(<ComponentSection nodePath="Part" componentType="BlockageBudget"
    data={{ MaxWaitSec: 60, MaxIdleSec: 120 }} overriddenFields={new Set()} consumedOnly
    viewer={null} signalStore={null} onFieldEdit={commit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
  // The first attempt rejects; async act also drains watchSection's catch/finally before retry.
  await act(async () => {
    await state.started;
    await expect(state.attempts[0]).rejects.toThrow('Adapter chunk unavailable');
  });
  expect(state.load).toHaveBeenCalledTimes(1);
  const input = screen.getByRole('textbox', { name: 'MaxWaitSec' });
  fireEvent.change(input, { target: { value: '100' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(commit).not.toHaveBeenCalled();
  // The successful retry and its captured group-loader promise commit rule readiness.
  await act(async () => {
    await state.attempts[1];
    expect(state.groups).not.toBeNull();
    await state.groups;
  });
  expect(document.querySelector('[data-rules-ready]')).not.toBeNull();
  expect(state.load).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(commit).toHaveBeenCalledWith('MaxWaitSec', 100);
  // The final accepted Enter release runs on the controlled timeout clock.
  await releaseInspectorDraft();
});

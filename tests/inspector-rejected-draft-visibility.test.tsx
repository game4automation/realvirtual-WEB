// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { prepareInspectorRules, releaseInspectorDraft, setupInspectorRuleClock, warmInspectorRuleModules } from './helpers/inspector-rule-setup';


const state = vi.hoisted(() => {
  let notify!: () => void;
  const called = new Promise<void>(resolve => { notify = resolve; });
  return { loaded: false, finish: null as null | (() => void), listeners: new Set<() => void>(), called, notify };
});
vi.mock('../src/core/engine/rv-ui-meta', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-ui-meta')>(),
  uiMetaLoaded: () => state.loaded,
  uiMetaOf: (type: string, field: string) => state.loaded && type === 'DraftVisibilityFixture' && ['Value', 'Other'].includes(field)
    ? { visibleWhen: { field: 'Enabled', eq: true } } : undefined,
  subscribeUiMeta: (fn: () => void) => { state.listeners.add(fn); return () => { state.listeners.delete(fn); }; },
  ensureUiMeta: () => new Promise<void>(resolve => {
    state.finish = () => { state.loaded = true; state.listeners.forEach(fn => fn()); resolve(); };
    state.notify();
  }),
}));
import { ComponentSection } from '../src/core/hmi/rv-component-section';
// Module scope is outside the per-test limit; warm explicitly to preserve adapter-retry control.
await warmInspectorRuleModules();
setupInspectorRuleClock();
afterEach(() => { setActiveEditTarget(null); });

it('keeps a rejected Enter and blur draft, releases only the corrected row, and discards on Escape', async () => {
  registerComponentSchema('DraftVisibilityFixture', {
    Enabled: { type: 'boolean', default: false },
    Value: { type: 'number', integer: true, default: 2 },
    Other: { type: 'number', integer: true, default: 2 },
  });
  setActiveEditTarget({ available: true, persistsTo: 'variant', setField() {}, unsetField() {},
    withTransaction: async (_label, fn) => fn() });
  const commit = vi.fn();
  const view = render(<ComponentSection nodePath="Part" componentType="DraftVisibilityFixture"
    data={{ Enabled: false, Value: 2, Other: 2 }} overriddenFields={new Set()} consumedOnly
    viewer={null} signalStore={null} onFieldEdit={commit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
  // The mocked ensureUiMeta call follows both lazy imports.
  await prepareInspectorRules(state.called);
  expect(state.finish).toBeTypeOf('function');
  const row = (field: string) => view.container.querySelector<HTMLElement>(`[data-field="${field}"]`);
  const input = row('Value')!.querySelector<HTMLInputElement>('input')!;
  const other = row('Other')!.querySelector<HTMLInputElement>('input')!;
  fireEvent.change(other, { target: { value: '1.5' } });
  act(() => input.focus());
  fireEvent.change(input, { target: { value: '1.5' } });
  await act(async () => { state.finish!(); });
  fireEvent.keyDown(input, { key: 'Enter' });
  // The Enter release timer runs after the rejected editor commit.
  await releaseInspectorDraft();
  expect(row('Value')!.querySelector('input')).toBe(input);
  expect(row('Value')!.querySelector('[role="alert"]')).not.toBeNull();
  expect(input.value).toBe('1.5');
  expect(document.activeElement).toBe(input);
  expect(commit).not.toHaveBeenCalled();
  fireEvent.blur(input, { relatedTarget: other });
  // The focusout release timer observes the retained refusal.
  await releaseInspectorDraft();
  expect(row('Value')!.querySelector('input')).toBe(input);
  expect(input.value).toBe('1.5');
  fireEvent.change(input, { target: { value: '3' } });
  fireEvent.blur(input, { relatedTarget: input.parentElement });
  // The in-row blur commit leaves this draft protected.
  await releaseInspectorDraft();
  expect(row('Value')!.querySelector('input')).toBe(input);
  fireEvent.keyDown(input, { key: 'Enter' });
  // The accepted Enter release timer removes only the corrected dirty-row marker.
  await releaseInspectorDraft();
  expect(row('Value')).toBeNull();
  expect(commit).toHaveBeenCalledWith('Value', 3);
  expect(row('Other')!.querySelector('input')).toBe(other);
  expect(other.value).toBe('1.5');
  commit.mockClear();
  fireEvent.keyDown(other, { key: 'Escape' });
  // The Escape release timer discards the remaining dirty-row marker.
  await releaseInspectorDraft();
  expect(row('Other')).toBeNull();
  expect(commit).not.toHaveBeenCalled();
});

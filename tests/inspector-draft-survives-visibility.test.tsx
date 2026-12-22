// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import '../src/core/engine/rv-mu-data-writer';
import { prepareInspectorRules, releaseInspectorDraft, setupInspectorRuleClock, warmInspectorRuleModules } from './helpers/inspector-rule-setup';


const state = vi.hoisted(() => {
  let notify!: () => void;
  const called = new Promise<void>(resolve => { notify = resolve; });
  return { loaded: false, finish: null as null | (() => void), listeners: new Set<() => void>(), called, notify };
});
vi.mock('../src/core/engine/rv-ui-meta', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-ui-meta')>(),
  uiMetaLoaded: () => state.loaded,
  uiMetaOf: (_type: string, field: string) => state.loaded && field === 'Field'
    ? { visibleWhen: { field: 'Kind', eq: 'never' } } : undefined,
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

it('preserves the dirty input and focus through hidden metadata, then releases on Escape', async () => {
  const commit = vi.fn();
  const section = (path: string) => <ComponentSection nodePath={path} componentType="MUDataWriter"
    data={{ Field: 'Code' }} overriddenFields={new Set()} consumedOnly viewer={null} signalStore={null}
    onFieldEdit={commit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />;
  const dirty = render(section('Dirty'));
  const clean = render(section('Clean'));
  // The mocked ensureUiMeta call follows both lazy imports.
  await prepareInspectorRules(state.called);
  expect(state.finish).toBeTypeOf('function');
  const input = dirty.container.querySelector<HTMLInputElement>('[data-field="Field"] input')!;
  act(() => input.focus());
  fireEvent.change(input, { target: { value: 'Draft' } });
  // Metadata publication and the group-loader continuation commit visibility inside act.
  await act(async () => { state.finish!(); });
  expect(clean.container.querySelector('[data-field="Field"]')).toBeNull();
  expect(dirty.container.querySelector('[data-field="Field"] input')).toBe(input);
  expect(input.value).toBe('Draft');
  expect(document.activeElement).toBe(input);
  expect(commit).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Escape' });
  // The Escape release timer discards the dirty-row marker.
  await releaseInspectorDraft();
  expect(dirty.container.querySelector('[data-field="Field"]')).toBeNull();
  expect(commit).not.toHaveBeenCalled();
});

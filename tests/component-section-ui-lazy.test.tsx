// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { persistCollapsed } from '../src/core/hmi/collapse';
import '../src/core/engine/rv-mu-data-writer';
import { releaseInspectorDraft, warmInspectorRuleModules } from './helpers/inspector-rule-setup';

const state = vi.hoisted(() => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  type Attempt = { promise: Promise<void>; reject: () => void; finish: () => void };
  return {
    loaded: false, calls: 0, listeners: new Set<() => void>(),
    attempts: [deferred<Attempt>(), deferred<Attempt>()],
    subscribed: [deferred<void>(), deferred<void>(), deferred<void>()],
  };
});
vi.mock('../src/core/engine/rv-ui-meta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-ui-meta')>(),
  subscribeUiMeta: (listener: () => void) => {
    state.listeners.add(listener);
    state.subscribed[state.listeners.size - 1].resolve();
    return () => { state.listeners.delete(listener); };
  },
  uiMetaLoaded: () => state.loaded,
  uiMetaOf: (_type: string, field: string) => state.loaded && field === 'Field' ? { group: 'Data' } : undefined,
  ensureUiMeta: () => {
    let resolve!: () => void, reject!: (error: Error) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    const attempt = {
      promise, reject: () => { reject(new Error('UI unavailable')); },
      finish: () => { state.loaded = true; state.listeners.forEach(listener => listener()); resolve(); },
    };
    state.attempts[state.calls++].resolve(attempt);
    return promise;
  },
}));
import { ComponentSection } from '../src/core/hmi/rv-component-section';

// Warm only the adapter/group modules outside the test limit; metadata stays unresolved.
await warmInspectorRuleModules();
// This case releases its controlled draft before switching to native keyboard input.
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => {
  cleanup();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
});

it('stays flat on failure, retries on a later section and preserves a focused dirty editor through metadata loading and group toggles', async () => {
  // Native input: real timers, polling accepted (LOP #365).
  persistCollapsed('rv-inspector-group-collapsed', 'MUDataWriter:Data', true);
  const first = render(<ComponentSection
    nodePath="Cell/First" componentType="MUDataWriter" data={{ Field: 'Code' }}
    overriddenFields={new Set()} consumedOnly={true} onFieldEdit={vi.fn()}
    onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null}
  />);
  // The mocked ensureUiMeta invocation acknowledges the first section's lazy loader.
  let firstAttempt!: Awaited<typeof state.attempts[0]['promise']>;
  await act(async () => { firstAttempt = await state.attempts[0].promise; });
  expect(firstAttempt.reject).toBeTypeOf('function');
  // Reject the captured attempt and flush loadGroups' rejection cleanup before retrying.
  await act(async () => { firstAttempt.reject(); await firstAttempt.promise.catch(() => undefined); });
  expect(screen.queryByRole('button', { name: 'Data' })).toBeNull();
  expect(screen.getAllByText('Field').length).toBeGreaterThan(0);

  const onFieldEdit = vi.fn();
  function StationSection() {
    const [data, setData] = useState<Record<string, unknown>>({ Field: 'Code' });
    return <ComponentSection
      nodePath="Cell/Station" componentType="MUDataWriter" data={data}
      overriddenFields={new Set()} consumedOnly={true} onFieldEdit={(field, value) => {
        onFieldEdit(field, value);
        // Blur commits through the row callback; the parent acknowledges the authored value.
        setData(previous => ({ ...previous, [field]: value }));
      }}
      onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null}
    />;
  }
  const { container } = render(<StationSection />);
  // The second subscribeUiMeta registration acknowledges the later section's adapter.
  await act(async () => { await state.subscribed[1].promise; });
  expect(state.listeners.size).toBe(2);
  const errors = vi.spyOn(console, 'error');
  const transient = render(<ComponentSection
    nodePath="Cell/Transient" componentType="MUDataWriter" data={{ Field: 'Other' }}
    overriddenFields={new Set()} consumedOnly onFieldEdit={vi.fn()}
    onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null}
  />);
  // The transient section's subscribeUiMeta registration acknowledges its adapter.
  await act(async () => { await state.subscribed[2].promise; });
  expect(state.listeners.size).toBe(3);
  transient.unmount();
  expect(state.listeners.size).toBe(2);
  const section = container.firstElementChild;
  // Metadata hydration sorts rows into schema order, so the section's first input can change.
  // Track the Field wrapper and its editor, independent of other rows such as the seeded Sensor.
  const fieldRow = container.querySelector<HTMLElement>('[data-field="Field"]')!;
  const input = fieldRow.querySelector('input')!;
  input.focus();
  fireEvent.change(input, { target: { value: 'Uncommitted draft' } });
  expect(document.activeElement).toBe(input);
  expect(onFieldEdit).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Data' })).toBeNull();
  expect(screen.getAllByText('Field').length).toBeGreaterThan(0);
  // The second ensureUiMeta invocation exposes the actual retry attempt.
  const secondAttempt = await state.attempts[1].promise;
  expect(state.calls).toBe(2);
  // Resolving that attempt publishes metadata and commits both sections' group continuations.
  await act(async () => { secondAttempt.finish(); await secondAttempt.promise; });
  expect(screen.getAllByRole('button', { name: 'Data' })).toHaveLength(2);
  expect(first.container.querySelector('[data-field=Field]')!.hasAttribute('hidden')).toBe(true);
  expect(JSON.parse(localStorage.getItem('rv-inspector-group-collapsed')!)).toContain('MUDataWriter:Data');
  first.unmount();
  expect(state.listeners.size).toBe(1);
  expect(errors.mock.calls.filter(call => /act|unmounted/i.test(String(call[0])))).toEqual([]);
  errors.mockRestore();
  const heading = screen.getByRole('button', { name: 'Data' });
  const assertDraft = (focused = true) => {
    expect(container.querySelector('[data-field="Field"]')).toBe(fieldRow);
    expect(fieldRow.querySelector('input')).toBe(input);
    expect(input.isConnected).toBe(true);
    expect(screen.getByDisplayValue('Uncommitted draft')).toBe(input);
    expect(input.value).toBe('Uncommitted draft');
    expect(document.activeElement).toBe(focused ? input : heading);
    expect((document.activeElement as HTMLElement).closest('[hidden]')).toBeNull();
    if (focused) expect(onFieldEdit).not.toHaveBeenCalled();
    else expect(onFieldEdit).toHaveBeenCalledWith('Field', 'Uncommitted draft');
  };
  assertDraft();
  expect(heading.hasAttribute('aria-controls')).toBe(false);
  expect(input.closest('[data-field=Field]')).not.toBeNull();
  expect(heading.getAttribute('aria-expanded')).toBe('true');
  // Programmatic click while the editor owns focus exercises focus rescue.
  fireEvent.click(heading);
  // Focus rescue blurs the editor; explicitly complete watchSection's zero-delay draft release.
  await releaseInspectorDraft();
  expect(heading.getAttribute('aria-expanded')).toBe('false');
  expect(input.closest('[hidden]')).not.toBeNull();
  assertDraft(false);
  fireEvent.click(heading);
  expect(heading.getAttribute('aria-expanded')).toBe('true');
  expect(input.closest('[hidden]')).toBeNull();
  assertDraft(false);
  // The controlled draft release is complete; native keys and their effects use real timers.
  vi.useRealTimers();
  for (const key of ['{Enter}', ' ']) {
    heading.focus();
    await userEvent.keyboard(key);
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(heading);
    expect(input.closest('[hidden]')).not.toBeNull();
    assertDraft(false);
    await userEvent.keyboard(key);
    expect(heading.getAttribute('aria-expanded')).toBe('true');
    expect(input.closest('[hidden]')).toBeNull();
    assertDraft(false);
  }
  expect(onFieldEdit).toHaveBeenCalledTimes(1);
  expect(container.firstElementChild).toBe(section);
  expect(screen.getAllByText('Field').length).toBeGreaterThan(0);
});

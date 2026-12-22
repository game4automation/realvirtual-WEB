// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { SignalBadge, SignalRow, formatSignalValue, useSignalValues } from '../src/core/hmi/rv-signal-badge';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { resetForceConfirm, requestForceConfirm, resolveForceConfirm } from '../src/core/hmi/force-confirm-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { useSignal, useSignalWrite } from '../src/hooks/use-signal';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { advanceTooltipEnter, finishTooltipGrow } from './helpers/tooltip-clock';
import { finishMuiGrow } from './helpers/mui-transition-clock';

// Warm the chunks outside the per-test limit; their separate lazy mounts still need imports awaited.
await import('../src/core/hmi/SignalTextDisplay');
await import('../src/core/hmi/ForceTextPopover');

function fixture(value = 'P-0042', maxLength = 40) {
  const store = new SignalStore();
  store.register('Code', 'Signals/Code', value, 'PLCInputText');
  store.setTextLimit('Code', maxLength);
  const viewer = {
    signalStore: store, signalBindingManager: undefined, registry: null,
    on: () => () => {},
  } as unknown as RVViewer;
  return { store, viewer };
}

async function renderBadge(viewer: RVViewer, plcType: string | undefined = 'PLCInputText') {
  const view = render(<ThemeProvider theme={rvDarkTheme}>
    <SignalBadge viewer={viewer} signalName="Code" direction="input" plcType={plcType} />
  </ThemeProvider>);
  // The synchronous render starts lazy(); await its import so act flushes the text-content retry commit.
  await act(async () => { await import('../src/core/hmi/SignalTextDisplay'); });
  return view;
}

async function openTextEditor(badge: HTMLElement) {
  fireEvent.click(badge);
  // The click starts lazy(); await its import so act flushes the retry, portal/autofocus and draft-initialization commits.
  await act(async () => { await import('../src/core/hmi/ForceTextPopover'); });
  const input = screen.getByRole('textbox', { name: 'Text value' }) as HTMLInputElement;
  await finishMuiGrow(input.closest<HTMLElement>('.MuiPopover-paper')!, rvDarkTheme);
  return input;
}

async function forceThrough(store: SignalStore, action: () => void | Promise<void>) {
  // Arm the force-set notification before the UI action crosses the confirmation promise.
  let unsubscribe!: () => void;
  const forced = new Promise<void>(resolve => {
    unsubscribe = store.subscribeForce(() => { unsubscribe(); resolve(); });
  });
  try {
    await act(async () => { await action(); await forced; });
  } finally {
    unsubscribe();
  }
}

async function allowForce() {
  const pending = requestForceConfirm();
  resolveForceConfirm(true);
  await pending;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => {
  cleanup(); resetForceConfirm();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers(); vi.restoreAllMocks();
});

describe('text signals in the HMI', () => {
  it.each(['P-0042', '', '0042'])('shows quoted text %j', async value => {
    const { viewer } = fixture(value);
    // The warmed SignalTextDisplay commits during renderBadge's async act.
    await renderBadge(viewer);
    expect(screen.getByRole('button').textContent).toContain(`"${value}"`);
  });

  it('shortens the badge at 32 UTF-16 units and preserves the full tooltip text', async () => {
    const value = 'a'.repeat(31) + '😀tail';
    const { viewer } = fixture(value, 80);
    // The warmed SignalTextDisplay commits during renderBadge's async act.
    await renderBadge(viewer);
    const badge = screen.getByRole('button');
    expect(badge.textContent).toContain(`"${'a'.repeat(31)}…"`);
    expect(formatSignalValue(value)).toBe(`"${value}"`);
    fireEvent.mouseOver(badge);
    // SignalBadge explicitly uses a 450 ms enter/enterNext delay before Tooltip's Grow.
    await advanceTooltipEnter(450);
    // The real Tooltip's Grow enter timer completes after its open commit.
    await finishTooltipGrow();
    expect(screen.getByRole('tooltip').textContent).toContain(`"${value}"`);
  });

  it('opens a free-text editor with the UTF-16 limit and counter, preserving numeric-looking strings', async () => {
    await allowForce();
    const { viewer, store } = fixture();
    await renderBadge(viewer);
    // The real click commits the warmed ForceTextPopover and its Grow enter timer.
    const input = await openTextEditor(screen.getByRole('button'));
    expect(input.value).toBe('P-0042');
    expect(input.inputMode).toBe('text');
    expect(input.maxLength).toBe(40);
    expect(screen.getByText('6/40')).toBeDefined();
    fireEvent.change(input, { target: { value: '0042' } });
    // The Enter action publishes the force-set notification after confirmation.
    await forceThrough(store, () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(store.getForcedValue('Code')).toBe('0042');
  });

  it('Enter forces an empty field as an empty string', async () => {
    await allowForce();
    const { viewer, store } = fixture();
    await renderBadge(viewer);
    // The real click commits the warmed ForceTextPopover and its Grow enter timer.
    const input = await openTextEditor(screen.getByRole('button'));
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByText('0/40')).toBeDefined();
    // The empty-field Enter action publishes the force-set notification after confirmation.
    await forceThrough(store, () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(store.isForced('Code')).toBe(true);
    expect(store.getForcedValue('Code')).toBe('');
  });

  it('supports Tab and Enter to open and force, then Escape cancels and restores focus', async () => {
    // Native input: real timers, polling accepted (LOP #365).
    vi.useRealTimers();
    await allowForce();
    const { viewer, store } = fixture();
    // Keep the warmed lazy import awaited after mount; native input settles on the real clock.
    await renderBadge(viewer);
    const badge = screen.getByRole('button');
    await userEvent.tab();
    expect(document.activeElement).toBe(badge);
    await userEvent.keyboard('{Enter}');
    const input = await screen.findByRole('textbox', { name: 'Text value' }) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: 'Lot-7' } });
    await userEvent.tab();
    expect(document.activeElement?.textContent).toBe('Force');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(store.getForcedValue('Code')).toBe('Lot-7'));
    await waitFor(() => expect(document.activeElement).toBe(badge));
    await userEvent.keyboard('{Enter}');
    const draft = await screen.findByRole('textbox', { name: 'Text value' });
    fireEvent.change(draft, { target: { value: 'cancelled' } });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    await waitFor(() => expect(store.getForcedValue('Code')).toBe('Lot-7'));
    await waitFor(() => expect(input.isConnected).toBe(false));    await waitFor(() => expect(document.activeElement).toBe(badge));
  });

  it('clamps pasted emoji by UTF-16 units without splitting a pair', async () => {
    await allowForce();
    const { viewer, store } = fixture('', 5);
    await renderBadge(viewer);
    // The real click commits the warmed ForceTextPopover and its Grow enter timer.
    const input = await openTextEditor(screen.getByRole('button'));
    fireEvent.change(input, { target: { value: 'abc😀' } });
    expect(input.value).toBe('abc😀');
    expect(screen.getByText('5/5')).toBeDefined();
    fireEvent.change(input, { target: { value: 'abcd😀' } });
    expect(input.value).toBe('abcd');
    expect(screen.getByText('4/5')).toBeDefined();
    // The clamped-field Enter action publishes the force-set notification after confirmation.
    await forceThrough(store, () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(store.getForcedValue('Code')).toBe('abcd');
  });

  it('defaults to the 4096-unit hard limit', async () => {
    const { viewer } = fixture('', 0);
    await renderBadge(viewer);
    // The real click commits the warmed ForceTextPopover and its Grow enter timer.
    const input = await openTextEditor(screen.getByRole('button'));
    expect(input.maxLength).toBe(4096);
    expect(screen.getByText('0/4096')).toBeDefined();
  });

  it('preserves a dirty force draft when the live signal changes', async () => {
    const { viewer } = fixture();
    const { rerender } = await renderBadge(viewer);
    // The real click commits the warmed ForceTextPopover and its Grow enter timer.
    const input = await openTextEditor(screen.getByRole('button'));
    fireEvent.change(input, { target: { value: 'my draft' } });
    rerender(<ThemeProvider theme={rvDarkTheme}>
      <SignalBadge viewer={viewer} signalName="Code" direction="input" plcType="PLCInputText" raw="live update" />
    </ThemeProvider>);
    expect(input.value).toBe('my draft');
  });

  // plan-2837 D7: the inspector shows the live value only in its header band (no Value row).
  it('shows the same quoted preview in the list row and the inspector header', async () => {
    const value = 'Lot-' + '7'.repeat(40);
    const { store } = fixture(value, 80);
    render(<ThemeProvider theme={rvDarkTheme}>
      <SignalRow label="Recipe" direction="input" plcType="PLCInputText" raw={value} />
      <ComponentSection nodePath="Signals/Code" componentType="PLCInputText" data={{ Name: 'Code' }}
        overriddenFields={new Set()} consumedOnly={false} signalValue={value}
        onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} signalStore={store} viewer={null} />
    </ThemeProvider>);
    // The inspector owns a separate lazy() instance; await the shared import after mount to flush both preview retries.
    await act(async () => { await import('../src/core/hmi/SignalTextDisplay'); });
    const preview = `"${value.slice(0, 32)}…"`;
    // The list row shows the preview inside its chip label ("In:Text …"), the header on its own.
    const previews = () => [...document.querySelectorAll('*')].filter(el => el.textContent?.includes(preview)
      && ![...el.children].some(child => child.textContent?.includes(preview))).length;
    expect(previews()).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByTitle(`"${value}"`).length).toBeGreaterThanOrEqual(2);
  });

  it('useSignal reads and writes strings and useSignalValues formats them', async () => {
    const { viewer, store } = fixture('0042');
    const { result } = renderHook(() => ({ value: useSignal('Code'), write: useSignalWrite('Code') }), {
      wrapper: ({ children }) => <RVViewerProvider value={viewer}>{children}</RVViewerProvider>,
    });
    expect(result.current.value).toBe('0042');
    act(() => result.current.write(''));
    expect(result.current.value).toBe('');
    expect(store.get('Code')).toBe('');
    const values = renderHook(() => useSignalValues(viewer, ['Code']));
    // renderHook commits useSignalValues' immediate initial tick before its refresh interval.
    expect(values.result.current.get('Code')?.value).toBe('""');
  });
});

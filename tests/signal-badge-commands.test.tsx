// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBadge, useSignalForce } from '../src/core/hmi/rv-signal-badge';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { clearBySource, getInstructions } from '../src/core/hmi/instruction-store';
import { getForceConfirmOpen, resetForceConfirm, resolveForceConfirm } from '../src/core/hmi/force-confirm-store';
import { setDocumentEditLock, setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import type { RVViewer } from '../src/core/rv-viewer';

vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});

const releases: Array<() => void> = [];
afterEach(() => {
  cleanup();
  releases.splice(0).reverse().forEach(fn => fn());
  resetForceConfirm();
  setDocumentEditLock(null);
  clearBySource('signal-force');
  vi.restoreAllMocks();
});

function fixture(type = 'Bool') {
  const store = new SignalStore();
  const raw = type === 'Bool' ? false : type === 'Text' ? 'old' : 0;
  store.register('S', 'Scene/S', raw, 'PLCOutput' + type);
  const viewer = { signalStore: store, currentModelRoot: {}, documentOpenId: 1 } as unknown as RVViewer;
  const hook = () => renderHook(() => useSignalForce(viewer, 'S'));
  const badge = (name = 'S') => render(<SignalBadge viewer={viewer} direction="output" signalName={name}
    plcType={'PLCOutput' + type} raw={raw} />);
  return { viewer, store, hook, badge };
}

describe('Signal chip command dispatch', () => {
  it('registers on first click without MCP and runs one force while the chip is pending, then releases', async () => {
    const f = fixture();
    const execute = vi.spyOn(commandRegistry, 'execute');
    expect(commandRegistry.get('signal.force')).toBeUndefined();
    const { container } = f.badge();
    const chip = container.querySelector<HTMLElement>('.MuiChip-root')!;
    fireEvent.click(chip);
    fireEvent.click(chip);
    expect(getForceConfirmOpen()).toBe(true);
    expect(f.store.isForced('S')).toBe(false);
    act(() => resolveForceConfirm(true));
    await waitFor(() => expect(f.store.getForcedValue('S')).toBe(true));
    expect(execute).toHaveBeenCalledTimes(1);
    const opts = { viewer: f.viewer, origin: 'ui', isCurrent: expect.any(Function) };
    expect(execute).toHaveBeenCalledWith('signal.force', { name: 'S', value: true }, opts);
    fireEvent.click(container.querySelector('.MuiChip-deleteIcon')!);
    await waitFor(() => expect(f.store.isForced('S')).toBe(false));
    expect(execute).toHaveBeenCalledWith('signal.unforce', { name: 'S' }, opts);
  });

  it.each(['documentOpenId', 'currentModelRoot', 'signalStore', 'disableForce', 'unmount', 'cancel'])(
    'does not write across %s while confirming', async change => {
      const f = fixture();
      const ui = f.hook();
      const pending = ui.result.current.toggle();
      expect(getForceConfirmOpen()).toBe(true);
      if (change === 'unmount') ui.unmount();
      else if (change === 'disableForce') act(() => { releases.push(setViewLockPolicy({ disableForce: true })); });
      else if (change !== 'cancel') Object.assign(f.viewer, { [change]: change === 'signalStore' ? new SignalStore() : {} });
      await act(async () => { resolveForceConfirm(change !== 'cancel'); await pending; });
      expect(f.store.isForced('S')).toBe(false);
      if (change === 'cancel') expect(getInstructions()).toHaveLength(0);
      if (change === 'unmount') expect(getInstructions().map(i => i.text)).toEqual(['Force not applied: the signal row was closed']);
    });

  it.each(['shared', 'inspector'])('allows runtime changes under the %s edit lock', async lock => {
    if (lock === 'shared') setDocumentEditLock('Shared model locked');
    else releases.push(setViewLockPolicy({ readOnlyInspector: true }));
    resolveForceConfirm(true);
    const f = fixture();
    const ui = f.hook();
    await act(async () => { await ui.result.current.force(true); });
    expect(f.store.getForcedValue('S')).toBe(true);
    await act(async () => { await ui.result.current.release(); });
    expect(f.store.isForced('S')).toBe(false);
  });

  it.each(['documentOpenId', 'currentModelRoot', 'signalStore', 'disableForce', 'unmount'])(
    'checks %s again after the dispatcher loads the implementation', async change => {
      const { ensureTestScopeCommandsRegistered } = await import('../src/core/testing/test-scope-command-descriptors');
      ensureTestScopeCommandsRegistered();
      const original = commandRegistry.get('signal.force')!;
      let finish!: () => void;
      const delay = new Promise<void>(resolve => { finish = resolve; });
      const impl = vi.fn(async () => { await delay; return original.impl(); });
      commandRegistry.register({ ...original, impl });
      releases.push(() => { commandRegistry.register(original); });
      const f = fixture();
      const ui = f.hook();
      resolveForceConfirm(true);
      const pending = ui.result.current.force(true);
      await waitFor(() => expect(impl).toHaveBeenCalledOnce());
      if (change === 'unmount') ui.unmount();
      else if (change === 'disableForce') act(() => { releases.push(setViewLockPolicy({ disableForce: true })); });
      else Object.assign(f.viewer, { [change]: change === 'signalStore' ? new SignalStore() : {} });
      await act(async () => { finish(); await pending; });
      expect(f.store.isForced('S')).toBe(false);
      if (change === 'unmount') expect(getInstructions()).toHaveLength(0);
      if (change === 'disableForce') expect(getInstructions().some(i => i.text?.includes('View-Lock'))).toBe(true);
    });

  it('reports an unknown signal through the viewer', async () => {
    resolveForceConfirm(true);
    const f = fixture();
    const { result } = renderHook(() => useSignalForce(f.viewer, 'Missing'));
    await act(async () => { await result.current.toggle(); });
    expect(f.store.isForced('Missing')).toBe(false);
    expect(getInstructions().some(item => item.text?.includes('Unknown signal'))).toBe(true);
  });

  it.each([0, 1])('toggles a Bool chip with numeric reading %i', async reading => {
    resolveForceConfirm(true);
    const f = fixture();
    f.store.set('S', reading);
    expect(f.store.get('S')).toBe(reading);
    const { container } = f.badge();
    fireEvent.click(container.querySelector('.MuiChip-root')!);
    await waitFor(() => expect(f.store.getForcedValue('S')).toBe(!reading));
  });

  it('uses the chip declaration for a numeric Bool without a registered store type', async () => {
    resolveForceConfirm(true);
    const f = fixture();
    f.store.set('PLC.Bit', 1);
    expect(f.store.getType('PLC.Bit')).toBeUndefined();
    const { container } = f.badge('PLC.Bit');
    fireEvent.click(container.querySelector('.MuiChip-root')!);
    await waitFor(() => expect(f.store.getForcedValue('PLC.Bit')).toBe(false));
  });

  it.each(['Bool', 'Float', 'Text'])('forces a CONNECT %s chip before the first reading', async type => {
    resolveForceConfirm(true);
    const { viewer, store } = fixture();
    const name = 'PLC.New';
    store.setSignalMeta(name, { source: 'CONNECT' });
    expect(store.get(name)).toBeUndefined();
    const { container } = render(<SignalBadge viewer={viewer} signalName={name} direction="input" plcType={'PLCInput' + type} />);
    const chip = container.querySelector('.MuiChip-root')!;
    expect(chip.textContent).toContain('—');
    fireEvent.click(chip);
    const value = type === 'Bool' ? true : type === 'Float' ? 3.5 : 'Lot 2';
    if (type !== 'Bool') {
      const input = await screen.findByRole('textbox');
      fireEvent.change(input, { target: { value: String(value) } });
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    await waitFor(() => expect(store.getForcedValue(name)).toBe(value));
  });

  it('opens a clean editor after dismissing a rejection', async () => {
    resolveForceConfirm(true);
    const { container } = fixture('Float').badge();
    vi.spyOn(commandRegistry, 'execute').mockResolvedValueOnce({ ok: false, kind: 'disabled', reason: 'Rejected value' });
    const chip = container.querySelector('.MuiChip-root')!;
    fireEvent.click(chip);
    const input = await screen.findByRole('textbox');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('Rejected value')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.isConnected).toBe(false);
    fireEvent.click(chip);
    expect(await screen.findByRole('textbox')).toBeTruthy();
    expect(screen.queryByText('Rejected value')).toBeNull();
  });

  it.each(['Float', 'Text'])('keeps the %s draft on refusal and closes only on success', async type => {
    const f = fixture(type);
    const execute = vi.spyOn(commandRegistry, 'execute');
    const { container } = f.badge();
    await waitFor(() => expect(container.querySelector('.MuiChip-root')).toBeTruthy());
    fireEvent.click(container.querySelector('.MuiChip-root')!);
    const input = await screen.findByRole('textbox') as HTMLInputElement;
    const value = type === 'Float' ? 3.5 : 'Lot 2';
    fireEvent.change(input, { target: { value: String(value) } });
    execute.mockResolvedValueOnce({ ok: false, kind: 'disabled', reason: 'Rejected value' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(getForceConfirmOpen()).toBe(true);
    expect(input.isConnected).toBe(true);
    act(() => resolveForceConfirm(true));
    expect(await screen.findByText('Rejected value')).toBeTruthy();
    expect(input.value).toBe(String(value));
    expect(f.store.isForced('S')).toBe(false);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(f.store.getForcedValue('S')).toBe(value));
    expect(execute).toHaveBeenLastCalledWith('signal.force', { name: 'S', value }, expect.objectContaining({ origin: 'ui' }));
    await waitFor(() => expect(input.isConnected).toBe(false));
  });
});

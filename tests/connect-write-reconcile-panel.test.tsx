// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ConnectWriteDropNotice, EditInterfaceDialog, InterfaceCard } from '../src/core/hmi/ConnectPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  _resetConnectStore, connectWriteDrops, connectWriteResyncResults, fetchStatus, reportConnectWriteDrop,
  type ConnectInterface, type ConnectWriteHealth,
} from '../src/core/hmi/connect-store';

const health: ConnectWriteHealth = { resyncCount: 3, failedWrites: 2, refusedWrites: 7, requeued: 0, droppedOverflow: 0, held: false };
const iface = (id: string): ConnectInterface => ({ id, type: 'PlcSimAdvanced', enabled: true, signals: [], updateCycleMs: 50, allowWebToPlc: true } as ConnectInterface);

function card(id: string, writeHealth?: ConnectWriteHealth) {
  return <InterfaceCard key={id} iface={iface(id)} status="Connected" writeHealth={writeHealth}
    overLimitSignals={[]} expanded={false} onToggle={() => {}} onSetEnabled={() => {}}
    onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />;
}

function mount(content: React.ReactNode) { return render(<ThemeProvider theme={rvDarkTheme}>{content}</ThemeProvider>); }

beforeEach(() => {
  _resetConnectStore(); connectWriteDrops.set({ count: 0 }); connectWriteResyncResults.set(() => ({}));
  ensureConnectCommandsRegistered();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetConnectStore(); });

describe('CONNECT write reconciliation presentation', () => {
  it('shows a command-backed row only when the interface reports writeHealth', () => {
    const view = mount(card('plc'));
    expect(screen.queryByText(/Writes: resyncs/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resync inputs' })).toBeNull();
    view.rerender(<ThemeProvider theme={rvDarkTheme}>{card('plc', health)}</ThemeProvider>);
    expect(screen.getByText('Writes: resyncs 3 failed 2 refused 7')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resync inputs' }).getAttribute('data-rv-command-id')).toBe('connect.interfaceResyncWrites');
  });

  it('shows transport drops once and keeps refused counters specific to each interface', () => {
    reportConnectWriteDrop(12, 'gate');
    mount(<><ConnectWriteDropNotice />{card('one', health)}{card('two', { ...health, refusedWrites: 4 })}</>);
    expect(screen.getAllByText(/CONNECT dropped 12 write/)).toHaveLength(1);
    expect(screen.getByText(/this tab is read-only \(another session holds the write seat or the document lease\)/)).toBeTruthy();
    expect(screen.getByText('Writes: resyncs 3 failed 2 refused 7')).toBeTruthy();
    expect(screen.getByText('Writes: resyncs 3 failed 2 refused 4')).toBeTruthy();
    act(() => connectWriteDrops.set({ count: 0 }));
    expect(screen.queryByText(/CONNECT dropped/)).toBeNull();
  });

  it('expires the timeout notice and explains legacy fallback', () => {
    let expire: (() => void) | undefined;
    const original = globalThis.setTimeout.bind(globalThis);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: Parameters<typeof setTimeout>[0], delay?: number) => {
      if (delay === 30_000 && typeof handler === 'function') expire = handler as () => void;
      return original(handler, delay);
    }) as typeof setTimeout);
    const view = mount(card('plc', { ...health, holdOutcome: 'timeout' }));
    expect(screen.getByText(/Write reconciliation timed out/)).toBeTruthy();
    act(() => expire!());
    expect(screen.queryByText(/Write reconciliation timed out/)).toBeNull();
    view.rerender(<ThemeProvider theme={rvDarkTheme}>{card('plc', { ...health, holdOutcome: 'legacy-fallback' })}</ThemeProvider>);
    expect(screen.getByText(/legacy delay/)).toBeTruthy();
    act(() => connectWriteResyncResults.set({ plc: 'Resync triggered' }));
    expect(screen.queryByText(/legacy delay/)).toBeNull();
  });

  it('shows and validates the refresh field only with reported writeHealth', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/status')
      ? new Response(JSON.stringify({ interfaces: [{ id: 'plc', status: 'Connected', writeHealth: health }] }), { status: 200 })
      : new Response('', { status: 404 })));
    const view = mount(<EditInterfaceDialog iface={iface('plc')} open onClose={() => {}} />);
    expect(screen.queryByLabelText('Write refresh (s, 0 = off)')).toBeNull();
    await act(async () => { await fetchStatus(); });
    const field = screen.getByLabelText('Write refresh (s, 0 = off)') as HTMLInputElement;
    expect(field.type).toBe('text');
    fireEvent.change(field, { target: { value: '3601' } });
    expect(screen.getByText('Enter a whole number from 0 to 3600.')).toBeTruthy();
    view.unmount();
  });

  it('keeps the signal class in the descriptor', () => {
    expect(commandRegistry.get('connect.interfaceResyncWrites')?.toolClass).toBe('signal');
  });
});

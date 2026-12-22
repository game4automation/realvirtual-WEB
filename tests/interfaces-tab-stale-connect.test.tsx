// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { InterfacesTab } from '../src/core/hmi/settings/InterfacesTab';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { INTERFACE_DEFAULTS, loadInterfaceSettings } from '../src/interfaces/interface-settings-store';

vi.mock('../src/interfaces/interface-settings-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/interfaces/interface-settings-store')>(),
  loadInterfaceSettings: vi.fn(),
  saveInterfaceSettings: vi.fn(),
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function renderTab() {
  const pending = deferred();
  const manager = {
    getActive: () => null,
    activate: vi.fn(() => pending.promise),
    deactivate: vi.fn(),
  };
  const viewer = { getPlugin: (id: string) => id === 'interface-manager' ? manager : null };
  vi.mocked(loadInterfaceSettings).mockReturnValue({ ...INTERFACE_DEFAULTS, activeType: 'none', autoConnect: false });
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer as never}><InterfacesTab /></RVViewerProvider>
    </ThemeProvider>,
  );
  return { manager, pending };
}

function selectProtocol(name: string) {
  fireEvent.mouseDown(screen.getAllByRole('combobox')[0]);
  fireEvent.click(screen.getByRole('option', { name }));
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('InterfacesTab activation attempts (plan-2431)', () => {
  it('ignores a rejected MQTT activation after switching to ctrlX', async () => {
    const { manager, pending } = renderTab();
    selectProtocol('MQTT');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(manager.activate).toHaveBeenCalledWith('mqtt', expect.objectContaining({ activeType: 'mqtt' }));
    expect(screen.getByRole('button', { name: 'Connecting...' })).toBeDisabled();
    selectProtocol('ctrlX (Bosch Rexroth)');
    expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
    await act(async () => { pending.reject(new Error('MQTT chunk unavailable')); });
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
    });
    expect(screen.getAllByRole('combobox')[0]).toHaveTextContent('ctrlX (Bosch Rexroth)');
  });

  it('keeps a newer ctrlX attempt connecting when the stale MQTT attempt rejects', async () => {
    const { manager, pending } = renderTab();
    const current = deferred();
    selectProtocol('MQTT');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    selectProtocol('ctrlX (Bosch Rexroth)');
    manager.activate.mockImplementationOnce(() => current.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(manager.activate).toHaveBeenLastCalledWith('ctrlx', expect.objectContaining({ activeType: 'ctrlx' }));
    await act(async () => { pending.reject(new Error('MQTT chunk unavailable')); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connecting...' })).toBeDisabled();
    await act(async () => { current.resolve(); });
    expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
  });

  it('shows the error from the current activation attempt', async () => {
    const { pending } = renderTab();
    selectProtocol('MQTT');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await act(async () => { pending.reject(new Error('MQTT chunk unavailable')); });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('MQTT chunk unavailable'));
    expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
  });
});

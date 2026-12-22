// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { _resetConnectStore, fetchInterfaces, setServerUrl } from '../src/core/hmi/connect-store';
import type { ConnectInterface } from '../src/core/hmi/connect-types';
import { EditInterfaceDialog } from '../src/core/hmi/connect/EditInterfaceDialog';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { installFakeGateway } from './_connect-ops-fake-gateway';

beforeEach(() => { _resetConnectStore(); setServerUrl('http://gw.test:5100'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetConnectStore(); });

async function open(brokerUrl = 'mqtt://broker', mqtt?: ConnectInterface['mqtt']) {
  const iface: ConnectInterface = { id: 'mqtt-1', type: 'MQTT', enabled: false, brokerUrl, signals: [], mqtt };
  const gateway = installFakeGateway({ interfaces: [iface] });
  await fetchInterfaces();
  const onClose = vi.fn();
  render(<ThemeProvider theme={rvDarkTheme}><EditInterfaceDialog iface={iface} open onClose={onClose} /></ThemeProvider>);
  return { gateway, onClose };
}

it('shows 5.0 for an old config and saves explicit 3.1.1, credentials and TLS through interface.patch', async () => {
  const { gateway, onClose } = await open();
  expect(screen.getByRole('combobox', { name: 'Protocol version' }).textContent).toContain('5.0');
  expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('password');
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Protocol version' }));
  fireEvent.click(await screen.findByRole('option', { name: '3.1.1' }));
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'new-password' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'TLS' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Allow untrusted certificate' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  const patch = gateway.opsCalls().flatMap(c => c.ops).find(op => op.op === 'interface.patch')?.patch;
  expect(patch).toMatchObject({ mqtt: {
    protocolVersion: '3.1.1', username: 'operator', password: 'new-password', useTls: true, allowUntrustedCertificate: true,
  } });
});

it('shows the stored password hint and sends null after clearing the field', async () => {
  const { gateway, onClose } = await open('mqtt://broker', { username: 'operator', password: null });
  expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
  expect(screen.getByText('Leave empty to keep the stored password.')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'replacement' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  const patch = gateway.opsCalls().flatMap(c => c.ops).find(op => op.op === 'interface.patch')?.patch;
  expect(patch).toMatchObject({ mqtt: { username: 'operator', password: null } });
});

it.each(['mqtts://broker', 'ssl://broker'])('shows TLS implied by %s', async url => {
  await open(url);
  const tls = screen.getByRole('checkbox', { name: 'TLS' }) as HTMLInputElement;
  expect(tls.checked).toBe(true);
  expect(tls.disabled).toBe(true);
  expect((screen.getByRole('checkbox', { name: 'Allow untrusted certificate' }) as HTMLInputElement).checked).toBe(false);
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { InterfaceCard } from '../src/core/hmi/connect/InterfaceCard';
import { _resetConnectStore, fetchStatus, getConnectSnapshot, parseInterfaceStatusRow, type ConnectInterface } from '../src/core/hmi/connect-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { NVL_STATUS_DETAILS } from './fixtures/connect-nvl-status';

const NVL: ConnectInterface = { id: 'nvl', type: 'Udp', enabled: true, signals: [], udp: {
  framing: 'CodesysNvl', localPort: 1203, localBindAddress: '0.0.0.0', remoteHost: '127.0.0.1',
  remotePort: 1202, littleEndian: true, symbolTable: '', splitChar: ';',
} };
const noop = () => {};

function card(details: unknown, iface = NVL, expanded = true) {
  return <ThemeProvider theme={rvDarkTheme}><InterfaceCard
    iface={iface} details={details} status="Connected" expanded={expanded} overLimitSignals={[]}
    onToggle={noop} onSetEnabled={noop} onBrowse={noop} onImport={noop} onEdit={noop} onDelete={noop}
  /></ThemeProvider>;
}

beforeEach(() => { _resetConnectStore(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); _resetConnectStore(); });

describe('CONNECT NVL telegram diagnostics', () => {
  it('retains details from /status and renders both lists, sender and foreign-ID warning', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => new Response(JSON.stringify(
      new URL(String(url)).pathname === '/status'
        ? { interfaces: [{ id: NVL.id, status: 'Connected', details: NVL_STATUS_DETAILS }] } : {},
    ), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    await fetchStatus();
    const status = getConnectSnapshot().interfaceStatus[NVL.id];
    expect(status.details).toEqual(NVL_STATUS_DETAILS);
    render(card(status.details));
    const block = screen.getByRole('group', { name: 'Telegrams' });
    const text = block.textContent;
    expect(text).toContain('PlcToTwin');
    expect(text).toContain('list ID 101');
    expect(text).toContain('Receive');
    expect(text).toContain('received 0');
    expect(text).toContain('complete 0');
    expect(text).toContain('TwinToPlc');
    expect(text).toContain('list ID 102');
    expect(text).toContain('Send');
    expect(text).toContain('sent 310');
    expect(within(block).getByText('never received')).toBeTruthy();
    expect(text).toContain('Last sender:127.0.0.1:50321');
    expect(text).toContain('Telegrams with unconfigured list ID 1: 42. Check the list identifier in the network properties of the CODESYS variable list.');
    expect(text).not.toContain('layout mismatches');
    expect(text).not.toContain('Invalid datagrams');
  });

  it('shows live updates, complete-image age, mismatches and invalid datagrams', () => {
    const view = render(card(NVL_STATUS_DETAILS));
    view.rerender(card({ ...NVL_STATUS_DETAILS, invalidDatagrams: 3, foreignTelegrams: 0,
      lists: [{ ...NVL_STATUS_DETAILS.lists[0], telegramsReceived: 12, completeImages: 4,
        lastCompleteAgeMs: 400, layoutMismatches: 2 }, { ...NVL_STATUS_DETAILS.lists[1], telegramsSent: 311 }],
    }));
    const text = screen.getByRole('group', { name: 'Telegrams' }).textContent;
    for (const expected of ['received 12', 'complete 4', 'last 0.4 s ago', 'layout mismatches 2', 'sent 311', 'Invalid datagrams: 3']) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('never received');
    expect(text).not.toContain('unconfigured list ID');
  });

  it('uses the generic foreign-ID warning for an older gateway', () => {
    const { foreignLists: _, ...older } = NVL_STATUS_DETAILS;
    render(card(older));
    expect(screen.getByRole('group', { name: 'Telegrams' }).textContent)
      .toContain('Telegrams with an unconfigured list ID: 42. Check the list identifier in the network properties of the CODESYS variable list.');
  });

  it('separates multiple foreign list IDs with commas', () => {
    render(card({ ...NVL_STATUS_DETAILS, foreignLists: [{ listId: 1 }, { listId: 7 }] }));
    expect(screen.getByRole('group', { name: 'Telegrams' }).textContent).toContain('unconfigured list ID 1, 7: 42.');
  });

  it.each([
    ['non-NVL UDP', NVL_STATUS_DETAILS, { ...NVL, udp: { ...NVL.udp!, framing: 'Raw' as const } }, true],
    ['non-UDP', NVL_STATUS_DETAILS, { ...NVL, type: 'MQTT' }, true],
    ['no details', undefined, NVL, true],
    ['null details', null, NVL, true],
    ['collapsed', NVL_STATUS_DETAILS, NVL, false],
    ['malformed details', 'bad', NVL, true],
  ] as const)('hides the block for %s', (_name, details, iface, expanded) => {
    render(card(details, iface, expanded));
    expect(screen.queryByRole('group', { name: 'Telegrams' })).toBeNull();
  });

  it('hides the block for an absent details field and does not invent missing counters', () => {
    const view = render(card(parseInterfaceStatusRow({ id: NVL.id, status: 'Connected' }).details));
    expect(screen.queryByRole('group', { name: 'Telegrams' })).toBeNull();
    view.rerender(card({ lists: [{ direction: 'Receive', name: 'Older list' }] }));
    const text = screen.getByRole('group', { name: 'Telegrams' }).textContent;
    expect(text).toContain('Older list');
    expect(text).not.toContain('never received');
    expect(text).not.toContain('complete');
    expect(text).not.toContain('Last sender');
  });

  it('preserves opaque diagnostics from other interface types', () => {
    const details = { protocol: 'other', health: { cycles: 3 } };
    expect(parseInterfaceStatusRow({ id: 'other', status: 'Connected', details }).details).toBe(details);
  });
});

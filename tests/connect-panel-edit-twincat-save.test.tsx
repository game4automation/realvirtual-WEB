// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Saving a Beckhoff ADS (TwinCat) interface from `EditInterfaceDialog` through the write core
 * (`POST /config/ops`, `interface.patch`).
 *
 * The form is seeded with `{ ...TWINCAT_SETTINGS_DEFAULTS, ...iface.twinCat }`; a defaults key the
 * gateway does not know (formerly `routeHostIp`) made every save fail with `ops-rejected`, and the
 * dialog swallowed the error. Pinned here: an untouched Save sends no unknown field, and a rejected
 * batch is shown in the dialog, which stays open.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import {
  _resetConnectStore,
  fetchInterfaces,
  setServerUrl,
  TWINCAT_SETTINGS_DEFAULTS,
  type ConnectInterface,
} from '../src/core/hmi/connect-store';
import { EditInterfaceDialog } from '../src/core/hmi/ConnectPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';

/** The fields of CONNECT's `TwinCatSettings` (ProtocolSettings.cs) as `GET /config` returns them. */
const GATEWAY_TWINCAT_FIELDS = [
  'netId', 'adsPort', 'mode', 'stringEncoding', 'maxSubCommands', 'writeAllInputsOnStart', 'readAllOutputsOnStart',
  'useEmbeddedRouter', 'routerLocalNetId', 'targetAddress', 'regExImportSignals', 'regExSkipSignals', 'regExSymbolIsInput',
];

function adsIface(): ConnectInterface {
  return {
    id: 'ads-1',
    type: 'TwinCat',
    enabled: true,
    updateCycleMs: 50,
    allowWebToPlc: false,
    signals: [],
    twinCat: {
      netId: '5.1.2.3.1.1',
      adsPort: 851,
      mode: 'SumCommand',
      maxSubCommands: 1000,
      writeAllInputsOnStart: false,
      readAllOutputsOnStart: false,
      useEmbeddedRouter: true,
      routerLocalNetId: null,
      regExImportSignals: [],
      regExSkipSignals: [],
      regExSymbolIsInput: [],
    },
  } as ConnectInterface;
}

let gw: FakeGateway;
let onClose: ReturnType<typeof vi.fn<() => void>>;

async function openDialog(): Promise<void> {
  gw = installFakeGateway({ interfaces: [adsIface()] });
  await fetchInterfaces();
  onClose = vi.fn<() => void>();
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <EditInterfaceDialog iface={adsIface()} open onClose={onClose} />
    </ThemeProvider>,
  );
}

const patches = () => gw.opsCalls().flatMap(c => c.ops)
  .filter(op => op.op === 'interface.patch')
  .map(op => (op as { patch?: Record<string, unknown> }).patch ?? {});

beforeEach(() => {
  _resetConnectStore();
  setServerUrl('http://gw.test:5100');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetConnectStore();
});

describe('EditInterfaceDialog — TwinCat save', () => {
  it('the defaults seed carries only fields CONNECT knows', () => {
    expect(Object.keys(TWINCAT_SETTINGS_DEFAULTS).filter(k => !GATEWAY_TWINCAT_FIELDS.includes(k))).toEqual([]);
  });

  it('a legacy config shows Latin1 without sending the field; selecting UTF-8 patches stringEncoding', async () => {
    // Not in the defaults: a gateway that predates the field would reject it in every save.
    expect(TWINCAT_SETTINGS_DEFAULTS).not.toHaveProperty('stringEncoding');
    expect(adsIface().twinCat).not.toHaveProperty('stringEncoding');

    await openDialog();
    const encoding = screen.getByRole('combobox', { name: 'String encoding' });
    expect(encoding.textContent).toContain('Latin-1 (ISO-8859-1)');
    expect(screen.getByText('Encoding of STRING symbols in the PLC project. WSTRING is always UTF-16 (UCS-2).')).toBeTruthy();
    fireEvent.mouseDown(encoding);
    fireEvent.click(await screen.findByRole('option', { name: 'UTF-8' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(patches().some(patch =>
      (patch.twinCat as Record<string, unknown> | undefined)?.stringEncoding === 'Utf8',
    )).toBe(true);
  });

  it('Save without a change sends no patch with an unknown field and closes', async () => {
    await openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    expect(gw.opsCalls().length).toBeGreaterThan(0);
    for (const patch of patches()) {
      const twinCat = patch.twinCat as Record<string, unknown> | undefined;
      if (twinCat) expect(Object.keys(twinCat).filter(k => !GATEWAY_TWINCAT_FIELDS.includes(k))).toEqual([]);
      expect(patch).not.toHaveProperty('twinCat.routeHostIp');
      // An untouched encoding is never sent (an older gateway would reject the member).
      expect(patch).not.toHaveProperty('twinCat.stringEncoding');
    }
    expect(screen.queryByTestId('edit-interface-save-error')).toBeNull();
  });

  it('a rejected batch shows the reasons in the dialog and keeps it open', async () => {
    await openDialog();
    gw.failOps.push({
      status: 400,
      body: { code: 'ops-rejected', errors: ["ops[0] interface.patch: invalid-patch: unknown member 'x'"], results: [] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const alert = await screen.findByTestId('edit-interface-save-error');
    expect(alert.textContent).toContain('CONNECT rejected the change, nothing was saved');
    expect(alert.textContent).toContain("invalid-patch: unknown member 'x'");
    expect(onClose).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

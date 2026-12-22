// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Multi-selection and bulk delete in the CONNECT signal list — the WIRING.
 *
 * signal-selection.test.ts covers the pure selection algebra. This file covers what that cannot
 * see: that a click on a row actually reaches the selection state, that Shift and Ctrl arrive as
 * the intended intent, and that the row menu deletes through ONE write — since plan-2025 F10 one
 * `removeSignals` call (one atomic batch of `signal.remove` on CONNECT's write core). The first
 * cut of this feature had green logic tests and a dead click path, so the wiring is asserted here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ConnectInterface, ConnectInterfaceSignal } from '../src/core/hmi/connect-store';
import { findSignalRowLabel, getSignalRowLabel, querySignalRowLabel } from './helpers/signal-row-label';

const updateInterfaceMock = vi.fn(async () => {});
const removeSignalsMock = vi.fn(async () => {});

// The row's edit affordances (and with them selection) are gated on the gateway-advertised
// schema. The store has no gateway in a test, so the schema is supplied here.
// The row's edit affordances (and with them selection) are gated on the gateway-advertised
// schema. The store has no gateway in a test, so the schema is supplied here.
vi.mock('../src/core/hmi/connect-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return {
    ...actual,
    getSignalSchema: () => ({ supportsManualAdd: true, dataTypes: ['Bool', 'Float'] })
  };
});
vi.mock('../src/core/hmi/connect-config-ops', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-config-ops')>();
  return {
    ...actual,
    updateInterface: (...args: unknown[]) => updateInterfaceMock(...(args as [
    ]))
  };
});
vi.mock('../src/core/hmi/connect-signal-ops', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-signal-ops')>();
  return {
    ...actual,
    removeSignals: (...args: unknown[]) => removeSignalsMock(...(args as [
    ]))
  };
});

const { _resetConnectStore } = await import('../src/core/hmi/connect-store');
const { SignalListView } = await import('../src/core/hmi/ConnectPanel');
const { rvDarkTheme } = await import('../src/core/hmi/theme');
const { RVViewerProvider } = await import('../src/hooks/use-viewer');

const viewerStub = {
  signalStore: null,
  registry: null,
  signalBindingManager: undefined,
} as unknown as RVViewer;

function signal(name: string, protocolAddress: string): ConnectInterfaceSignal {
  return { name, protocolAddress, type: 'PLCOutputBool', record: false };
}

/** Four flat MQTT signals under rv/demo/out — the shape of the reference case. */
function fixture(): ConnectInterface {
  return {
    id: 'mqtt-sel',
    type: 'MQTT',
    enabled: true,
    signals: [
      signal('Alpha', 'rv/demo/out/Alpha'),
      signal('Bravo', 'rv/demo/out/Bravo'),
      signal('Charlie', 'rv/demo/out/Charlie'),
      signal('Delta', 'rv/demo/out/Delta'),
    ],
  } as ConnectInterface;
}

function renderList(iface: ConnectInterface) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewerStub}>
        <div style={{ height: 400, display: 'flex', flexDirection: 'column' }}>
          <SignalListView iface={iface} overLimitSignals={[]} />
        </div>
      </RVViewerProvider>
    </ThemeProvider>,
  );
}

/**
 * The row element for a signal name. Anchored on `aria-selected`, which every selectable row
 * carries — `data-rv-depth` exists only on MQTT tree leaves, so it would miss topic-nested rows.
 */
function rowOf(name: string): HTMLElement {
  // Anchored on the row LABEL, not on any element containing the text: since
  // plan-422 F4 the chip renders the signal name as its own text node too, so a
  // bare getByText matches twice on every visible row.
  let node: HTMLElement | null = getSignalRowLabel(name);
  while (node && !node.hasAttribute('aria-selected')) node = node.parentElement;
  if (!node) throw new Error(`no row for '${name}'`);
  return node;
}

const isSelected = (name: string) => rowOf(name).getAttribute('aria-selected') === 'true';

beforeEach(() => {
  cleanup();
  localStorage.clear();
  _resetConnectStore();
  updateInterfaceMock.mockClear();
  removeSignalsMock.mockClear();
});

describe('CONNECT signal list — multi-selection wiring', () => {
  it('selection toolbar: count, help and Clear', () => {
    renderList(fixture());
    expect(screen.queryByRole('toolbar', { name: 'Signal selection' })).toBeNull();
    fireEvent.click(rowOf('Alpha'));
    expect(screen.queryByRole('toolbar', { name: 'Signal selection' })).toBeNull();
    fireEvent.click(rowOf('Bravo'), { ctrlKey: true });
    const toolbar = screen.getByRole('toolbar', { name: 'Signal selection' });
    expect(within(toolbar).getByText('2 selected ·')).toBeTruthy();
    expect(within(toolbar).getByText('Shift/Ctrl+click to select several')).toBeTruthy();
    expect(rowOf('Alpha').title).toBe('Shift/Ctrl+click to select several');
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Clear' }));
    expect(isSelected('Alpha')).toBe(false);
    expect(isSelected('Bravo')).toBe(false);
    expect(screen.queryByRole('toolbar', { name: 'Signal selection' })).toBeNull();
  });

  it('selection toolbar: confirmed bulk delete', async () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Bravo'), { ctrlKey: true });
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Signal selection' })).getByRole('button', { name: 'Delete…' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete 2 signals?' });
    expect(removeSignalsMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2 signals' }));
    await waitFor(() => expect(removeSignalsMock).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(removeSignalsMock).toHaveBeenCalledWith('mqtt-sel', [{ name: 'Alpha' }, { name: 'Bravo' }]);
  });

  it.each(['Delete', 'Backspace'])('%s: confirm selected signals', key => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Bravo'), { ctrlKey: true });
    const list = screen.getByRole('region', { name: 'Signal list' });
    expect(document.activeElement).toBe(list);
    fireEvent.keyDown(list, { key });
    expect(screen.getByRole('dialog', { name: 'Delete 2 signals?' })).toBeTruthy();
    expect(removeSignalsMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(removeSignalsMock).not.toHaveBeenCalled();
  });

  it.each(['ctrlKey', 'metaKey'])('%s+A: filtered selection and Escape', async modifier => {
    renderList(fixture());
    fireEvent.click(rowOf('Delta'));
    fireEvent.click(screen.getByRole('button', { name: 'Filter signals' }));
    // The filter opener shares this accessible name; target the text input by role.
    const input = within(screen.getByRole('dialog', { name: 'Signal filters' }))
      .getByRole('textbox', { name: 'Filter signals' });
    fireEvent.change(input, { target: { value: 'Alpha' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Signal filters' })).toBeNull(), { timeout: 2000 });
    const list = screen.getByRole('region', { name: 'Signal list' });
    list.focus();
    fireEvent.keyDown(list, { key: 'a', [modifier]: true });
    expect(isSelected('Alpha')).toBe(true);
    // The old (now hidden) Delta selection must have been replaced, not extended.
    fireEvent.keyDown(list, { key: 'Delete' });
    const dialog = screen.getByRole('dialog', { name: "Delete signal 'Alpha'?" });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(isSelected('Alpha')).toBe(false);
    expect(removeSignalsMock).not.toHaveBeenCalled();
  });

  it('shortcuts: ignore inputs and outside focus', async () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Bravo'), { ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Filter signals' }));
    const input = within(screen.getByRole('dialog', { name: 'Signal filters' }))
      .getByRole('textbox', { name: 'Filter signals' });
    fireEvent.keyDown(input, { key: 'Delete' });
    fireEvent.keyDown(input, { key: 'Backspace' });
    fireEvent.keyDown(input, { key: 'a', ctrlKey: true });
    expect(isSelected('Charlie')).toBe(false);
    expect(isSelected('Delta')).toBe(false);
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Signal filters' })).toBeNull(), { timeout: 2000 });
    expect(isSelected('Alpha')).toBe(true);
    expect(isSelected('Bravo')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(removeSignalsMock).not.toHaveBeenCalled();
  });

  it('selects a row on a plain click', () => {
    renderList(fixture());
    expect(isSelected('Alpha')).toBe(false);
    fireEvent.click(rowOf('Alpha'));
    expect(isSelected('Alpha')).toBe(true);
  });

  it('replaces the selection on the next plain click', () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Charlie'));
    expect(isSelected('Alpha')).toBe(false);
    expect(isSelected('Charlie')).toBe(true);
  });

  it('adds to the selection with Ctrl+click', () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Charlie'), { ctrlKey: true });
    expect(isSelected('Alpha')).toBe(true);
    expect(isSelected('Charlie')).toBe(true);
    expect(isSelected('Bravo')).toBe(false);
  });

  it('spans a range with Shift+click, including the rows in between', () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Charlie'), { shiftKey: true });
    expect(isSelected('Alpha')).toBe(true);
    expect(isSelected('Bravo')).toBe(true);
    expect(isSelected('Charlie')).toBe(true);
    expect(isSelected('Delta')).toBe(false);
  });

  it('keeps the anchor so a second Shift+click narrows the same range', () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Delta'), { shiftKey: true });
    expect(isSelected('Delta')).toBe(true);
    fireEvent.click(rowOf('Bravo'), { shiftKey: true });
    expect(isSelected('Alpha')).toBe(true);
    expect(isSelected('Bravo')).toBe(true);
    expect(isSelected('Charlie')).toBe(false);
    expect(isSelected('Delta')).toBe(false);
  });

  it('opens the row menu on right-click and names the selected count', () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Bravo'), { ctrlKey: true });
    fireEvent.contextMenu(rowOf('Bravo'));
    expect(screen.getByText('Delete 2 signals…')).toBeTruthy();
  });

  it('reduces the selection when the menu opens outside it, so the count cannot mislead', () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.contextMenu(rowOf('Delta'));
    expect(isSelected('Alpha')).toBe(false);
    expect(isSelected('Delta')).toBe(true);
    expect(screen.getByText('Delete signal…')).toBeTruthy();
  });

  it('selects and deletes inside a ProcessImage topic, patching topics[] in the same write', async () => {
    const iface = {
      ...fixture(),
      topics: [{
        topic: 'Data_Q_1',
        mode: 'ProcessImage',
        signals: [signal('Motor', '%Q0.0'), signal('Valve', '%Q0.1'), signal('Lamp', '%Q0.2')],
      }],
    } as unknown as ConnectInterface;
    renderList(iface);

    // The group renders collapsed-by-default in some states; make sure the rows are there.
    // Data_Q_1 is the ProcessImage TOPIC group, not a signal row — plain text.
    if (!querySignalRowLabel('Motor')) fireEvent.click(screen.getByText('Data_Q_1'));

    fireEvent.click(rowOf('Motor'));
    fireEvent.click(rowOf('Valve'), { ctrlKey: true });
    expect(isSelected('Motor')).toBe(true);
    expect(isSelected('Valve')).toBe(true);

    fireEvent.contextMenu(rowOf('Valve'));
    fireEvent.click(screen.getByText('Delete 2 signals…'));
    fireEvent.click(await screen.findByRole('button', { name: /Delete 2 signals/ }));

    expect(removeSignalsMock).toHaveBeenCalledTimes(1);
    expect(updateInterfaceMock).not.toHaveBeenCalled();
    const [, entries] = removeSignalsMock.mock.calls[0] as unknown as [string, Array<{ name: string; topic?: string }>];
    // Only the two topic signals, addressed in their topic container; nothing flat.
    expect(entries.map(e => [e.name, e.topic]).sort()).toEqual([['Motor', 'Data_Q_1'], ['Valve', 'Data_Q_1']]);
  });

  it('deletes every selected signal in ONE write', async () => {
    renderList(fixture());
    fireEvent.click(rowOf('Alpha'));
    fireEvent.click(rowOf('Charlie'), { shiftKey: true });   // Alpha, Bravo, Charlie
    fireEvent.contextMenu(rowOf('Bravo'));
    fireEvent.click(screen.getByText('Delete 3 signals…'));

    // Confirm through the shared dialog rather than a window.confirm.
    fireEvent.click(await screen.findByRole('button', { name: /Delete 3 signals/ }));

    expect(removeSignalsMock).toHaveBeenCalledTimes(1);
    const [id, entries] = removeSignalsMock.mock.calls[0] as unknown as [string, Array<{ name: string; topic?: string }>];
    expect(id).toBe('mqtt-sel');
    expect(entries).toEqual([{ name: 'Alpha' }, { name: 'Bravo' }, { name: 'Charlie' }]);
  });
});

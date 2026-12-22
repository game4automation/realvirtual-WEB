// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** The signal card uses the same commands as the standalone rows. The gateway mock covers
 * both flat and topic lists, including rules that allow an empty address. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactNode } from 'react';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  applySignalBinding,
  connectToServer,
  fetchInterfaces,
  fetchInterfaceTypes,
  setServerUrl,
  _resetConnectStore,
  type ConnectInterface,
} from '../src/core/hmi/connect-store';
import {
  collectBindingPlaces,
  describeSignalType,
  PLCSignalSections,
  SIGNAL_RENAME_HINT,
} from '../src/core/hmi/rv-plc-signal-inspector';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { rememberBrowse } from '../src/core/hmi/connect-discovery-selection';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';
import { SIGNAL_RENAME_COMMAND, clearAllProblems } from '../src/core/hmi/problems-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ComponentSection } from '../src/core/hmi/rv-component-section';

const wrap = (children: ReactNode) => <ThemeProvider theme={rvDarkTheme}>{children}</ThemeProvider>;

/** A viewer whose SignalStore reports the node's RUNTIME name — the key CONNECT couples by. */
function viewerWithSignal(path: string, runtimeName: string | null): RVViewer {
  return {
    signalStore: {
      exactNameForPath: (p: string) => (p === path && runtimeName ? runtimeName : undefined),
      nameForPath: () => undefined,
      getSignalMeta: () => undefined,
      labelOf: (name: string) => name,
      unitOf: () => undefined,
      modelMeta: () => undefined,
      onPlcIndexChanged: () => () => {},
      onCatalogChanged: () => () => {},
    },
    registry: null,
  } as unknown as RVViewer;
}

const sig = (name: string, protocolAddress = '', type = 'PLCOutputBool') =>
  ({ name, protocolAddress, type, record: false });

const S7: ConnectInterface = {
  id: 's7-cell1', type: 'S7', enabled: true, ipAddress: '127.0.0.1',
  signals: [sig('DB_FG01.Start', 'DB10.DBX4.1')],
};

const MQTT: ConnectInterface = {
  id: 'mqtt-pi', type: 'MQTT', enabled: true, brokerUrl: 'mqtt://localhost:1883',
  signals: [],
  topics: [
    { topic: 'plant/io', mode: 'Single', signals: [sig('DB_FG01.Start')] },
    { topic: 'plant/pi', mode: 'ProcessImage', signals: [sig('DB_FG01.Start')] },
  ],
};

const TYPES = {
  types: [
    {
      type: 'S7', label: 'Siemens S7', description: '', defaults: {},
      signals: {
        supportsDiscovery: true, supportsManualAdd: true, addressValidatable: true,
        directionFromAddress: true, addressLabel: 'Address', addressHint: '', addressExamples: [],
        dataTypes: ['Bool'], addressRule: { signals: 'required' },
      },
    },
    {
      type: 'MQTT', label: 'MQTT Broker', description: '', defaults: {},
      signals: {
        supportsDiscovery: true, supportsManualAdd: true, addressValidatable: true,
        directionFromAddress: false, addressLabel: 'Topic', addressHint: '', addressExamples: [],
        dataTypes: ['Bool'],
        addressRule: {
          signals: 'required',
          topicModes: { Single: 'container-topic', Json: 'none', ProcessImage: 'required' },
        },
      },
    },
  ],
};

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), {
  status: 200, headers: { 'Content-Type': 'application/json' },
}));

let puts: Array<{ id: string; body: ConnectInterface }> = [];

async function connectGateway(interfaces: ConnectInterface[]): Promise<void> {
  puts = [];
  setServerUrl('http://gw.test:5100');
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (u.includes('/health')) return json({ status: 'ok', version: '6.3.47', build: 1 });
    if (u.includes('/interface-types')) return json(TYPES);
    if ((init?.method ?? 'GET') === 'PUT' && u.includes('/config/interfaces/')) {
      puts.push({
        id: decodeURIComponent(u.split('/config/interfaces/')[1]),
        body: JSON.parse(init!.body as string) as ConnectInterface,
      });
      return json({ success: true });
    }
    if (u.includes('/config/interfaces')) return json(interfaces);
    return json({});
  });
  // The section is gated on a real CONNECT CONNECTION, not merely on a filled interface list —
  // that is what makes the disabled state honest. So the test connects for real.
  await connectToServer();
  await fetchInterfaces();
  await fetchInterfaceTypes();
}

const PATH = 'Cell/Signals/Start';
const DATA = { Name: 'DB_FG01.Start', Comment: 'Conveyor start', OriginDataType: 'BOOL' };

function expand() {
  fireEvent.click(screen.getByText('PLC binding'));
}

function signalCard(runtimeName = DATA.Name, readOnlyLive = false, mode = 'editor') {
  const viewer = { ...viewerWithSignal(PATH, runtimeName), modes: { activeMode: mode } } as unknown as RVViewer;
  return wrap(<ComponentSection nodePath={PATH} componentType="PLCOutputBool" data={DATA}
    overriddenFields={new Set()} consumedOnly={false} signalValue="false" readOnlyLive={readOnlyLive}
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
    viewer={viewer} signalStore={null} />);
}

beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal', 'signals.typeSwitch']);
  _resetConnectStore();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  clearAllProblems();
  vi.unstubAllGlobals();
  _resetConnectStore();
  vi.restoreAllMocks();
});

describe('plan-589 — inspector "Signal" section', () => {
  it('separates the configured address from the last browse for each interface', async () => {
    await connectGateway([S7, MQTT]);
    rememberBrowse(S7.id, [{ symbolKey: DATA.Name, displayName: 'Start', browsePath: 'Start',
      protocolAddress: 'DB10.DBX4.1', direction: 'output', dataType: 'Bool' }]);
    rememberBrowse(MQTT.id, []);
    render(signalCard());
    expect(screen.getByText('Changed since last browse')).toBeTruthy();
    expand();
    expect(screen.queryByText(/Browse ·/)).toBeNull();
    const s7 = document.querySelector('[data-rv-binding="s7-cell1"]')!;
    expect(s7.textContent).toContain('DB10.DBX4.1');
    expect(s7.textContent).not.toContain('Changed since last browse');
    const mqtt = document.querySelector('[data-rv-binding="mqtt-pi#plant/io"]')!;
    expect(mqtt.textContent).toContain('Changed since last browse:');
    expect(mqtt.textContent).not.toContain('Show in Problems');
  });

  it('shows the live duplicate count at the symbol and links to the existing Problems window', async () => {
    await connectGateway([S7]);
    const { viewer } = makeSyncFixture(root => {
      for (const name of ['A', 'B', 'C']) node(name, root, plc('PLCOutputBool', DATA.Name));
    });
    render(wrap(<PLCSignalSections viewer={viewer} nodePath="Asset/A" componentType="PLCOutputBool" data={DATA} />));
    expect(screen.getByText(/Duplicate symbol — 3 signals share this name in this scope/)).toBeTruthy();
    expect(screen.getByText('Duplicate symbol')).toBeTruthy();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    fireEvent.click(screen.getByText('Show in Problems'));
    expect(execute).toHaveBeenCalledWith('ui.panel.open', { panelId: 'problems' }, { viewer, origin: 'ui' });
  });

  it('shows the runtime name as no inline editor; without the rename command the rename is disabled', () => {
    render(wrap(
      <PLCSignalSections
        viewer={viewerWithSignal(PATH, 'DB_FG01.Start')}
        nodePath={PATH} componentType="PLCOutputBool_1" data={DATA}
      />,
    ));

    const name = screen.getByTestId('rv-signal-name');
    expect(name.textContent).toBe('DB_FG01.Start');
    // Not a text field: no input to type into — the rename goes through the dialog.
    expect(name.getAttribute('aria-readonly')).toBe('true');
    expect(name.querySelector('input')).toBeNull();
    // No command registered here → the rename button is disabled and the reason is the command's.
    const open = screen.getByTestId('rv-signal-rename-open') as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    expect(name.getAttribute('role')).toBeNull();
  });

  it('plan-590: the name row opens the rename dialog when editor.signalRename is enabled', async () => {
    const calls: unknown[] = [];
    const off = commandRegistry.register({
      id: SIGNAL_RENAME_COMMAND, label: 'Rename signal', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: {
        enabled: () => true,
        run: (_ctx, args) => {
          calls.push(args);
          return {
            dryRun: true,
            preview: {
              oldName: 'DB_FG01.Start', newName: 'DB_FG01.Run', nodePath: PATH, signalType: 'PLCOutputBool',
              ok: true, blockers: [], warnings: [], wireChanges: [], requiresWireConfirmation: false,
              counts: {}, steps: [{ kind: 'signal-name', label: 'Start', write: true }], owners: [PATH],
              scope: 'the open document', connect: {
                state: 'not-connected', changedInterfaces: [], changedMappings: 0, inactiveProfiles: [], liveInGateway: false,
              },
            },
          };
        },
      },
    });
    try {
      await connectGateway([S7]);
      rememberBrowse(S7.id, [{ symbolKey: 'DB_FG01.Run', suggestedName: 'DB_FG01.Run', displayName: 'Run',
        protocolAddress: 'Q4.1', dataType: 'Bool', direction: 'output', browsePath: 'Run' }]);
      const viewer = { ...viewerWithSignal(PATH, 'DB_FG01.Start'), selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
      render(wrap(
        <PLCSignalSections viewer={viewer} nodePath={PATH} componentType="PLCOutputBool" data={DATA} />,
      ));
      const name = screen.getByTestId('rv-signal-name');
      expect(name.getAttribute('role')).toBe('button');
      expect(name.getAttribute('aria-readonly')).toBeNull();
      expect(name.getAttribute('title')).toBe(SIGNAL_RENAME_HINT);
      fireEvent.click(name);
      const input = await screen.findByTestId('rv-signal-rename-input') as HTMLInputElement;
      expect(input.value).toBe('DB_FG01.Start');
      const choices = document.getElementById(input.getAttribute('list')!) as HTMLDataListElement;
      expect(choices.options[0].value).toBe('DB_FG01.Run');
      fireEvent.change(input, { target: { value: 'DB_FG01.Run' } });
      await waitFor(() => expect(screen.getByTestId('rv-signal-rename-group-signal-name')).toBeTruthy());
      expect(calls[calls.length - 1]).toEqual({ path: PATH, newName: 'DB_FG01.Run', dryRun: true });
    } finally {
      off();
    }
  });

  it('closes an open rename dialog when the section shows another signal', async () => {
    const off = commandRegistry.register({
      id: SIGNAL_RENAME_COMMAND, label: 'Rename signal', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: { enabled: () => true, run: () => ({ dryRun: true, preview: null }) },
    });
    try {
      const viewer = { ...viewerWithSignal(PATH, 'DB_FG01.Start'), selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
      const view = render(wrap(<PLCSignalSections viewer={viewer} nodePath={PATH} componentType="PLCOutputBool" data={DATA} />));
      fireEvent.click(screen.getByTestId('rv-signal-name'));
      expect(await screen.findByTestId('rv-signal-rename-input')).toBeTruthy();
      view.rerender(wrap(<PLCSignalSections viewer={viewer} nodePath="Cell/Signals/Stop" componentType="PLCOutputBool"
        data={{ ...DATA, Name: 'DB_FG01.Stop' }} />));
      await waitFor(() => expect(screen.queryByTestId('rv-signal-rename-input')).toBeNull());
    } finally {
      off();
    }
  });

  it('the compact signal card (ComponentSection) offers exactly one rename action', async () => {
    // The card owns the Symbol row. Embedding the binding section must not duplicate it.
    const off = commandRegistry.register({
      id: SIGNAL_RENAME_COMMAND, label: 'Rename signal', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: { enabled: () => true, run: () => ({ dryRun: true, preview: null }) },
    });
    try {
      const viewer = { ...viewerWithSignal(PATH, 'DB_FG01.Start'), selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
      render(wrap(
        <ComponentSection
          nodePath={PATH} componentType="PLCOutputBool" data={DATA}
          overriddenFields={new Set()} consumedOnly={false} signalValue="false"
          onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}}
          viewer={viewer} signalStore={null}
        />,
      ));
      expect(screen.getByText('Symbol')).toBeTruthy();
      expect(screen.getByTestId('rv-signal-name').getAttribute('role')).toBe('button');
      const open = screen.getByTestId('rv-signal-rename-open') as HTMLButtonElement;
      expect(open.disabled).toBe(false);
      fireEvent.click(open);
      const input = await screen.findByTestId('rv-signal-rename-input') as HTMLInputElement;
      expect(input.value).toBe('DB_FG01.Start');
    } finally {
      off();
    }
  });

  it('shows the RUNTIME name when it differs from the persisted asset-local symbol', () => {
    render(wrap(
      <PLCSignalSections
        viewer={viewerWithSignal(PATH, 'Cell2.DB_FG01.Start')}
        nodePath={PATH} componentType="PLCOutputBool" data={DATA}
      />,
    ));
    expect(screen.getByTestId('rv-signal-name').textContent).toBe(DATA.Name);
    expect(screen.getByText('Cell2.DB_FG01.Start')).toBeTruthy();
  });

  it('falls back to the persisted symbol when the store has not registered the node', () => {
    render(wrap(
      <PLCSignalSections
        viewer={viewerWithSignal(PATH, null)}
        nodePath={PATH} componentType="PLCOutputBool" data={DATA}
      />,
    ));
    expect(screen.getByTestId('rv-signal-name').textContent).toBe('DB_FG01.Start');
  });

  it('edits Comment and OriginDataType through the inspector field path, never the Name', async () => {
    const edits: Array<[string, unknown]> = [];
    render(wrap(
      <PLCSignalSections
        viewer={viewerWithSignal(PATH, 'DB_FG01.Start')}
        nodePath={PATH} componentType="PLCOutputBool" data={DATA}
        onFieldEdit={(field, value) => edits.push([field, value])}
      />,
    ));

    const dataType = screen.getByRole('textbox', { name: 'OriginDataType' }) as HTMLInputElement;
    const comment = screen.getByRole('textbox', { name: 'Comment' }) as HTMLTextAreaElement;
    expect(dataType.value).toBe('BOOL');
    expect(comment).toBeInstanceOf(HTMLTextAreaElement);
    expect(comment.value).toBe('Conveyor start');
    fireEvent.change(dataType, { target: { value: 'INT' } });
    fireEvent.blur(dataType);
    fireEvent.change(comment, { target: { value: 'Belt start\nSecond line' } });
    fireEvent.keyDown(comment, { key: 'Enter' });
    expect(edits).toEqual([['OriginDataType', 'INT']]);
    fireEvent.blur(comment);

    expect(edits).toEqual([['OriginDataType', 'INT'], ['Comment', 'Belt start\nSecond line']]);
    // No field write may ever carry the name.
    expect(edits.some(([field]) => field === 'Name')).toBe(false);
  });

  it('names the type and direction in words', () => {
    expect(describeSignalType('PLCOutputBool_1')).toBe('PLC Output · Bool');
    expect(describeSignalType('PLCInputFloat')).toBe('PLC Input · Float');
    expect(describeSignalType('Drive')).toBe('Drive');
  });

  // 6.11.4 quick fix: until signals.typeSwitch is released, type and direction are the Quick Edit selects.
  it('dispatches the selected type and the direction toggle once each for the displayed signal', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const calls: unknown[] = [];
    const off = ['editor.convertSignal', 'editor.toggleSignalDirection'].map(id => commandRegistry.register({
      id, label: id, readOnly: false, scope: 'none', available: true,
      unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: {
        enabled: (_ctx, args) => {
          const { target } = args as { target?: string };
          if (target === 'Bool') return { reason: 'Already this datatype' };
          return target === 'Float' ? { reason: 'Float unavailable' } : true;
        },
        run: (_ctx, args) => { calls.push([id, args]); },
      },
    }));
    try {
      render(signalCard());
      const type = screen.getByRole('combobox', { name: 'Signal data type' });
      const direction = screen.getByRole('combobox', { name: 'Signal direction' });
      expect(type.textContent).toBe('Bool');
      expect(direction.textContent).toBe('Output');
      fireEvent.mouseDown(type);
      expect((await screen.findByRole('option', { name: /Float unavailable/ })).getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(screen.getByRole('option', { name: 'Int' }));
      await waitFor(() => expect(calls).toEqual([['editor.convertSignal', { path: PATH, target: 'Int' }]]));
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
      fireEvent.mouseDown(direction);
      fireEvent.click(await screen.findByRole('option', { name: 'Input' }));
      await waitFor(() => expect(calls).toEqual([
        ['editor.convertSignal', { path: PATH, target: 'Int' }],
        ['editor.toggleSignalDirection', { path: PATH }],
      ]));
    } finally {
      off.forEach(unregister => unregister());
    }
  });

  it('keeps a stored Text visible and explains disabled commands in the full section', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const off = ['editor.convertSignal', 'editor.toggleSignalDirection'].map(id => commandRegistry.register({
      id, label: id, readOnly: false, scope: 'none', available: true,
      unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: { enabled: () => ({ reason: 'Locked signal' }), run: () => { throw new Error('Locked'); } },
    }));
    try {
      render(wrap(<PLCSignalSections viewer={viewerWithSignal(PATH, DATA.Name)} nodePath={PATH}
        componentType="PLCInputText_1" data={DATA} onFieldEdit={vi.fn()} />));
      expect(screen.getByRole('combobox', { name: 'Signal data type' }).textContent).toBe('Text');
      for (const name of ['Signal data type', 'Signal direction']) {
        const select = screen.getByRole('combobox', { name });
        expect(select.getAttribute('aria-disabled')).toBe('true');
        expect(select.closest('[title]')?.getAttribute('title')).toBe('Locked signal');
      }
    } finally {
      off.forEach(unregister => unregister());
    }
  });

  it.each([
    ['card', true], ['section', true], ['card', false], ['section', false],
  ] as const)('keeps type, symbol and comment read-only in the %s (typeSwitch released: %s)', (surface, typeSwitch) => {
    if (!typeSwitch) vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    render(surface === 'card' ? signalCard(DATA.Name, true) : wrap(
      <PLCSignalSections viewer={viewerWithSignal(PATH, DATA.Name)} nodePath={PATH}
        componentType="PLCOutputBool_1" data={DATA} readOnly onFieldEdit={vi.fn()} />,
    ));
    expect(screen.getByText('PLC Output · Bool')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('rv-signal-rename-open')).toBeNull();
    expect(screen.getByTestId('rv-signal-name').getAttribute('role')).toBeNull();
    const style = getComputedStyle(screen.getByText(DATA.Comment));
    expect(style.whiteSpace).toBe('pre-wrap');
    expect(style.overflowWrap).toBe('anywhere');
  });
});

describe('plan-589 — inspector "PLC binding" section', () => {
  it('shows one non-expandable line without CONNECT or interfaces', async () => {
    const view = render(signalCard());
    const row = screen.getByTestId('rv-plc-binding-disabled');
    expect(within(row).getByTestId('rv-plc-binding-hint').textContent).toBe('CONNECT not connected');
    expect(row.querySelector('button,[role="button"]')).toBeNull();
    expect(screen.queryByTestId('rv-plc-binding-section')).toBeNull();
    view.unmount();
    await connectGateway([]);
    render(signalCard());
    expect(screen.getByText('No CONNECT interfaces')).toBeTruthy();
    expect(screen.queryByTestId('rv-plc-binding-section')).toBeNull();
  });

  it('shows the full address in the collapsed summary, then a single block with PLC metadata', async () => {
    await connectGateway([{ ...S7, signals: [{ ...sig(DATA.Name, 'Q4.1'), dataType: 'Bool', comment: 'PLC text' }] }]);
    render(signalCard());
    expect(screen.getByTestId('rv-plc-binding-section').getAttribute('data-open')).toBe('false');
    expect(screen.getByText('Bound to s7-cell1')).toBeTruthy();
    const address = screen.getByTitle('Q4.1');
    expect(address.getAttribute('aria-label')).toBe('Q4.1');
    expect(address.querySelector('bdi')?.textContent).toBe('Q4.1');
    expect(screen.queryByText(/PLC comment:/)).toBeNull();
    expect(screen.getByDisplayValue(DATA.Comment).tagName).toBe('TEXTAREA');
    const order = ['Symbol', 'Runtime name', 'Type', 'Comment', 'Global', 'Unit', 'Format', 'PLC data type', 'PLC binding'];
    for (const [i, label] of order.slice(1).entries()) {
      expect(screen.getByText(order[i]).compareDocumentPosition(screen.getByText(label))
        & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.queryByText('Value')).toBeNull();
    expect(screen.getAllByText('false')).toHaveLength(1);
    expand();
    expect(screen.queryByText('Bound to s7-cell1')).toBeNull();
    expect(screen.getByText('Q4.1 · Bool')).toBeTruthy();
    expect(screen.getByText('PLC comment: PLC text')).toBeTruthy();
    expect(screen.queryByText('Address')).toBeNull();
    expect(screen.queryByText('Bind…')).toBeNull();
  });

  it('lists only bound places and combines unbound targets into one menu', async () => {
    await connectGateway([S7, MQTT, { ...S7, id: 's7-cell2', signals: [] }]);
    render(signalCard());
    expect(screen.getByText('Bound to 2 interfaces')).toBeTruthy();
    expect(screen.getByText('Multiple bindings')).toBeTruthy();
    expect(screen.getByText('Address required')).toBeTruthy();
    expect(screen.getByText('⚠ 2')).toBeTruthy();
    expect(screen.queryByText(/Not bound on/)).toBeNull();
    expand();
    expect(screen.queryByText('Multiple bindings')).toBeNull();
    expect(Array.from(document.querySelectorAll('[data-rv-binding]'), el => el.getAttribute('data-rv-binding')))
      .toEqual(['s7-cell1', 'mqtt-pi#plant/io', 'mqtt-pi#plant/pi']);
    expect(screen.getByText('mqtt-pi (signals), s7-cell2')).toBeTruthy();
    expect(screen.getByText(/Not bound on/)).toBeTruthy();
    const required = screen.getByText(/Address required — the gateway skips this signal/);
    expect(required.closest('[data-rv-binding]')?.getAttribute('data-rv-binding')).toBe('mqtt-pi#plant/pi');
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    fireEvent.click(screen.getByText('Show in Problems'));
    expect(execute).toHaveBeenCalledWith('ui.panel.open', { panelId: 'problems' }, expect.objectContaining({ origin: 'ui' }));
    fireEvent.click(screen.getByText('Bind…'));
    expect((await screen.findAllByRole('menuitem')).map(item => item.textContent)).toEqual(['mqtt-pi (signals)', 's7-cell2']);
    fireEvent.click(screen.getByRole('menuitem', { name: 's7-cell2' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('opens the only unbound target directly from the closed summary', async () => {
    await connectGateway([{ ...S7, signals: [] }]);
    render(signalCard());
    expect(screen.getByText('Not bound')).toBeTruthy();
    fireEvent.click(screen.getByText('Bind…'));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('allows commissioning to edit addresses while keeping the model read-only', async () => {
    await connectGateway([S7]);
    render(signalCard(DATA.Name, true, 'commissioning'));
    expect(screen.getByText('Runtime name')).toBeTruthy();
    expect(screen.getByText('PLC data type')).toBeTruthy();
    expect(screen.getByText('BOOL')).toBeTruthy();
    expect(screen.getByText(DATA.Comment)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Global')).toBeNull();
    expect(screen.queryByText('Direction')).toBeNull();
    expect(screen.queryByTestId('rv-signal-rename-open')).toBeNull();
    expand();
    fireEvent.click(screen.getByLabelText("Edit 'DB_FG01.Start' on s7-cell1"));
    const dialog = within(await screen.findByRole('dialog'));
    expect((dialog.getByTestId('rv-signal-address-input') as HTMLInputElement).disabled).toBe(false);
  });

  it('closes an open binding editor when the viewer switches to HMI', async () => {
    await connectGateway([S7]);
    const listeners = new Set<() => void>();
    const modes = { activeMode: 'commissioning', subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    } };
    const viewer = { ...viewerWithSignal(PATH, DATA.Name), modes } as unknown as RVViewer;
    render(wrap(<PLCSignalSections viewer={viewer} nodePath={PATH} componentType="PLCOutputBool" data={DATA} />));
    fireEvent.keyDown(screen.getByRole('button', { name: 'PLC binding' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText("Edit 'DB_FG01.Start' on s7-cell1"));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    act(() => { modes.activeMode = 'hmi'; listeners.forEach(fn => fn()); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('PLC binding')).toBeNull();
  });

  it.each(['viewer', 'hmi', 'read-only'])('hides binding and model editors in %s', async mode => {
    await connectGateway([S7]);
    render(signalCard(DATA.Name, mode === 'read-only', mode));
    for (const label of ['Symbol', 'Type', 'Comment', DATA.Comment]) expect(screen.getByText(label)).toBeTruthy();
    for (const label of ['Runtime name', 'PLC data type', 'PLC binding', 'Global', 'Direction', 'Value']) {
      expect(screen.queryByText(label)).toBeNull();
    }
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('rv-signal-rename-open')).toBeNull();
    expect(screen.queryByLabelText(/^(Bind|Edit|Remove) '/)).toBeNull();
  });

  it('binds the registered name in the selected topic through one command, with the complete draft', async () => {
    await connectGateway([MQTT]);
    const run = vi.fn();
    const off = commandRegistry.register({
      id: 'editor.signalSetBinding', label: 'Bind', readOnly: false, scope: 'none',
      available: true, unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: { enabled: () => true, run },
    });
    try {
      render(signalCard('Station.Start'));
      fireEvent.click(screen.getByText('Bind…'));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'mqtt-pi · plant/io' }));
      const dialog = within(await screen.findByRole('dialog'));
      expect((dialog.getByTestId('rv-signal-name-input') as HTMLInputElement).readOnly).toBe(true);
      fireEvent.change(dialog.getByLabelText('Comment (optional)'), { target: { value: 'PLC note' } });
      fireEvent.click(dialog.getByRole('checkbox'));
      fireEvent.click(dialog.getByRole('button', { name: 'Add' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][1]).toEqual({
        interfaceId: MQTT.id, topic: 'plant/io', name: 'Station.Start',
        dialog: { originalName: null, signal: {
          ...sig('Station.Start'), dataType: 'BOOL', record: true, comment: 'PLC note',
        } },
      });
      expect(puts).toHaveLength(0);
    } finally { off(); }
  });

  it('keeps a refused edit open, retries with all acquisition fields and shows a refused removal', async () => {
    const signal = { ...sig(DATA.Name, 'ns=2;s=Start'), dataType: 'Bool', comment: 'Before',
      subscribeValue: false, pollValue: true, pollCycleMs: 125, record: true };
    await connectGateway([{ id: 'opc', type: 'OpcUa', enabled: true, signals: [signal] }]);
    let refused = true;
    const run = vi.fn();
    const off = commandRegistry.register({
      id: 'editor.signalSetBinding', label: 'Edit', readOnly: false, scope: 'none',
      available: true, unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: { enabled: () => refused ? { reason: 'PLC binding locked' } : true, run },
    });
    try {
      render(signalCard());
      expand();
      fireEvent.click(screen.getByLabelText("Edit 'DB_FG01.Start' on opc"));
      const dialog = within(await screen.findByRole('dialog'));
      fireEvent.change(dialog.getByTestId('rv-signal-address-input'), { target: { value: 'ns=2;s=Run' } });
      fireEvent.change(dialog.getByLabelText('Comment (optional)'), { target: { value: 'After' } });
      const save = dialog.getByRole('button', { name: 'Save' });
      fireEvent.click(save);
      expect(await dialog.findByText('PLC binding locked')).toBeTruthy();
      expect(dialog.getByDisplayValue('After')).toBeTruthy();
      expect(run).not.toHaveBeenCalled();
      refused = false;
      fireEvent.click(save);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(run.mock.calls[0][1]).toEqual({
        name: DATA.Name, interfaceId: 'opc',
        dialog: { originalName: DATA.Name, signal: { ...signal, protocolAddress: 'ns=2;s=Run', comment: 'After' } },
      });
      refused = true;
      fireEvent.click(screen.getByLabelText("Remove 'DB_FG01.Start' from opc"));
      expect(await screen.findByText('PLC binding locked')).toBeTruthy();
      expect(run).toHaveBeenCalledTimes(1);
      expect(puts).toHaveLength(0);
    } finally { off(); }
  });

  it('removes the binding from the addressed container only through the command', async () => {
    await connectGateway([MQTT]);
    const removeBinding = vi.fn((args: Parameters<typeof applySignalBinding>[0]) => applySignalBinding(args));
    const off = commandRegistry.register({
      id: 'editor.signalSetBinding', label: 'Remove PLC binding', readOnly: false, scope: 'none',
      available: true, unavailableReason: 'n/a', argsSchema: {}, impl: () => Promise.resolve(null),
      eagerImpl: {
        enabled: () => true,
        run: (_ctx, args) => removeBinding(args as Parameters<typeof applySignalBinding>[0]),
      },
    });
    try {
      render(signalCard());
      expand();
      fireEvent.click(await screen.findByLabelText("Remove 'DB_FG01.Start' from mqtt-pi · plant/io"));
      await waitFor(() => expect(puts).toHaveLength(1));
      expect(removeBinding).toHaveBeenCalledTimes(1);
      expect(removeBinding).toHaveBeenCalledWith({
        name: DATA.Name, interfaceId: MQTT.id, topic: 'plant/io', remove: true,
      });
      const topics = puts[0].body.topics!;
      expect(topics.find((t) => t.topic === 'plant/io')!.signals).toEqual([]);
      expect(topics.find((t) => t.topic === 'plant/pi')!.signals).toHaveLength(1);
    } finally { off(); }
  });
});

describe('plan-589 — binding places and their status text', () => {
  it('leaves model-managed interfaces (FMI) out — their signals ARE the model', () => {
    const fmi: ConnectInterface = { id: 'fmu-1', type: 'FMI', enabled: true, signals: [sig('X')] };
    expect(collectBindingPlaces([fmi, S7], 'X').map((p) => p.key)).toEqual(['s7-cell1']);
  });
});

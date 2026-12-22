// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ConnectInterface, UdpSettings } from '../src/core/hmi/connect-types';
import type { ModelPlcSignal } from '../src/core/import/rv-plc-automap';
import type { ConnectNvlExportArgs } from '../src/core/hmi/connect-nvl-export-command';
import type { ConnectNvlImportArgs } from '../src/core/hmi/connect-nvl-command';
import type { GvlExportResult } from '../src/core/import/codesys-gvl-export';
import type { getOpenDocumentBase } from '../src/core/editor/active-asset-store';

const state = vi.hoisted(() => ({
  snapshot: { serverUrl: 'http://localhost:5100', interfaces: [] as ConnectInterface[] }, model: [] as ModelPlcSignal[], viewer: {},
  capable: true, base: null as ReturnType<typeof getOpenDocumentBase>,
  download: vi.fn(), release: vi.fn(), listen: new Set<() => void>(),
}));
vi.mock('../src/hooks/use-viewer', async original => ({ ...await original<typeof import('../src/hooks/use-viewer')>(), useOptionalViewer: () => state.viewer }));
vi.mock('../src/core/editor/active-asset-store', async original => ({ ...await original<typeof import('../src/core/editor/active-asset-store')>(), getOpenDocumentBase: () => state.base }));
vi.mock('../src/core/import/rv-plc-automap', async original => ({ ...await original<typeof import('../src/core/import/rv-plc-automap')>(), collectModelPlcSignals: () => state.model }));
vi.mock('../src/core/hmi/rv-download-text-file', () => ({ downloadTextFile: state.download }));
vi.mock('../src/core/hmi/connect-state', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-state')>(),
  getConnectSnapshot: () => state.snapshot, gatewaySupportsNvl: () => state.capable,
  subscribeConnectStore: (listener: () => void) => { state.listen.add(listener); return () => { state.listen.delete(listener); }; },
  holdConnectConfigEditing: () => state.release,
}));
import { UdpFieldsBlock } from '../src/core/hmi/ConnectPanel';
import NvlExportDialog from '../src/core/hmi/connect-nvl-export';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { UDP_SETTINGS_DEFAULTS, _resetConnectStore } from '../src/core/hmi/connect-store';
import { buildGvlExport } from '../src/core/import/codesys-gvl-export';

const target = () => state.snapshot.interfaces[0];
const imports = () => execute.mock.calls.filter(([id]) => id === 'connect.nvlImport').map(([, args]) => args as ConnectNvlImportArgs);
const imported = { ok: true, value: { imported: true, conflicts: [] } };
const spyExecute = () => vi.spyOn(commandRegistry, 'execute');
let execute: ReturnType<typeof spyExecute>;
let proposal: GvlExportResult;
let applyImport: (args: ConnectNvlImportArgs) => unknown;

beforeEach(() => {
  state.capable = true; state.base = null;
  state.download.mockReset(); state.release.mockReset();
  state.model = [
    { name: 'Cell.Flag', localName: 'Flag', type: 'PLCOutputBool', comment: 'Run enabled' },
    { name: 'Cell.Position', localName: 'Position', type: 'PLCOutputFloat', comment: 'Target position' },
    { name: 'Cell.Ready', localName: 'Ready', type: 'PLCInputBool' },
  ];
  state.snapshot = { serverUrl: 'http://localhost:5100', interfaces: [{ id: 'cell', type: 'Udp', enabled: true, allowWebToPlc: true, signals: [],
    udp: { ...UDP_SETTINGS_DEFAULTS, framing: 'CodesysNvl', remoteHost: '127.0.0.1', localPort: 1203, remotePort: 1202, nvlLists: [] } }] };
  applyImport = () => imported;
  execute = spyExecute().mockImplementation(async (id, raw) => {
    if (id === 'connect.nvlImport') return await applyImport(raw as ConnectNvlImportArgs) as never;
    expect(id).toBe('connect.nvlExport');
    const args = raw as ConnectNvlExportArgs;
    try {
      const lists = target().udp!.nvlLists ?? [];
      const defaultId = (direction: 'Send' | 'Receive', fallback: number) => {
        const matching = lists.filter(l => l.direction === direction);
        return matching.length === 1 ? matching[0].listId : fallback;
      };
      proposal = buildGvlExport(state.model, { interfaceName: 'Cell', floatType: args.floatType ?? 'REAL',
        listIdPlcToTwin: args.listIdPlcToTwin ?? defaultId('Receive', 1), listIdTwinToPlc: args.listIdTwinToPlc ?? defaultId('Send', 2),
        senderAddress: args.senderAddress ?? '', senderPort: target().udp!.localPort, receiverPort: target().udp!.remotePort,
        intervalMs: args.intervalMs ?? 50, minGapMs: 20, exclude: args.exclude ?? [] });
      return { ok: true, value: proposal } as never;
    } catch (e) { return { ok: false, reason: (e as Error).message } as never; }
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetConnectStore(); state.listen.clear(); });

async function open() {
  const close = vi.fn();
  await act(async () => { render(<NvlExportDialog targetInterfaceId="cell" onClose={close} />); });
  return close;
}
async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}
async function edit(name: string, value: string) {
  const input = screen.getByRole('textbox', { name });
  await act(async () => { fireEvent.change(input, { target: { value } }); });
  await act(async () => { fireEvent.blur(input); });
}

it('shows the button only with NVL framing and a capable gateway; refuses unsaved UDP edits', async () => {
  let view: ReturnType<typeof render>;
  const fields = (value: UdpSettings) => <UdpFieldsBlock interfaceId="cell" value={value} onChange={vi.fn()} />;
  await act(async () => { view = render(fields(target().udp!)); });
  expect((screen.getByRole('button', { name: 'Export .gvl…' }) as HTMLButtonElement).disabled).toBe(false);
  for (const patch of [{ localPort: 1303 }, { remotePort: 1302 }, { remoteHost: '192.0.2.1' }]) {
    await act(async () => { view.rerender(fields({ ...target().udp!, ...patch })); });
    expect((screen.getByRole('button', { name: 'Export .gvl…' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Save the interface first')).toBeTruthy();
  }
  await act(async () => { view.rerender(fields({ ...target().udp!, framing: 'Raw' })); });
  expect(screen.queryByRole('button', { name: 'Export .gvl…' })).toBeNull();
  target().udp!.framing = 'Raw';
  await act(async () => { view.rerender(fields({ ...target().udp!, framing: 'CodesysNvl' })); });
  expect((screen.getByRole('button', { name: 'Export .gvl…' }) as HTMLButtonElement).disabled).toBe(true);
  state.capable = false;
  await act(async () => { view.rerender(fields(target().udp!)); });
  expect(screen.queryByRole('button', { name: 'Export .gvl…' })).toBeNull();
});

it('opens the lazy dialog from the button', async () => {
  await act(async () => { render(<UdpFieldsBlock interfaceId="cell" value={target().udp!} onChange={vi.fn()} />); });
  await click('Export .gvl…');
  expect((await screen.findByRole('dialog')).textContent).toContain('Export CODESYS network variable lists');
});

it('P0 removes the generator prefix in the NVL preview only', async () => {
  state.model[0].comment = '%Q0.0 · Main motor';
  await open();
  const table = await screen.findByRole('table', { name: 'PLC outputs' });
  expect(within(table).getByText('Main motor')).toBeTruthy();
  expect(table.textContent).not.toContain('%Q0.0');
  expect(state.model[0].comment).toBe('%Q0.0 · Main motor');
});

it('shows command counts, ports, defaults, comments, notices, and every rejected signal with its reason', async () => {
  state.model.push({ name: 'Cell.Text', localName: 'Text', type: 'PLCInputText' },
    { name: 'Cell.Foreign', localName: 'Foreign', type: 'PLCOutputBool' },
    { name: 'Cell.A', localName: 'bad-name', type: 'PLCOutputBool' },
    { name: 'Cell.B', localName: 'bad_name', type: 'PLCOutputBool' });
  state.snapshot.interfaces.push({ id: 'other', signals: [{ name: 'Cell.Foreign' }] } as ConnectInterface);
  await open();
  expect(screen.getByText('3 variables, 6 bytes, 1 telegram')).toBeTruthy();
  expect(screen.getByText('1 variables, 1 bytes, 1 telegram')).toBeTruthy();
  expect(screen.getByText('Port 1203')).toBeTruthy(); expect(screen.getByText('Port 1202')).toBeTruthy();
  expect(screen.getByText('20 ms')).toBeTruthy();
  expect(screen.getByText('Cell.A: exported as bad_name.')).toBeTruthy();
  expect(screen.getByText(/Cell.Text: Unsupported signal type PLCInputText/)).toBeTruthy();
  expect(screen.getByText('Cell.Foreign: Signal already belongs to another interface.')).toBeTruthy();
  expect(screen.getByText('Cell.B: Identifier collides with another selected signal (case-insensitive).')).toBeTruthy();
  expect((screen.getByRole('checkbox', { name: 'Include Cell.Foreign' }) as HTMLInputElement).checked).toBe(false);
  expect(within(screen.getByRole('table', { name: 'PLC outputs' })).getByText('Run enabled')).toBeTruthy();
});

it('updates the command layout when a signal is deselected and when LREAL is selected', async () => {
  await open();
  await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Include Cell.Flag' })); });
  expect(screen.getByText('1 variables, 4 bytes, 1 telegram')).toBeTruthy();
  await act(async () => { fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Float type' })); });
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'LREAL' })); });
  expect(screen.getByText('1 variables, 8 bytes, 1 telegram')).toBeTruthy();
  await click('No outputs');
  expect(proposal.files.map(f => f.direction)).toEqual(['Send']);
  await click('All outputs');
  expect(screen.getByText('2 variables, 9 bytes, 1 telegram')).toBeTruthy();
});

it('locks export with a visible reason when a non-loopback target address is empty', async () => {
  target().udp!.remoteHost = '192.0.2.1';
  await open();
  expect((screen.getByRole('textbox', { name: 'Sender target address' }) as HTMLInputElement).value).toBe('');
  expect(screen.getByText('Enter the sender target address before exporting.')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement).disabled).toBe(true);
  await edit('Sender target address', '192.0.2.10');
  expect((screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement).disabled).toBe(false);
});

it('warns on loopback and equal ports without locking export', async () => {
  target().udp!.remoteHost = '::1'; target().udp!.localPort = 1202;
  await open();
  expect(screen.getByText(/CONNECT and the PLC use the same port.*1203 \/ 1202/)).toBeTruthy();
  expect((screen.getByRole('textbox', { name: 'Sender target address' }) as HTMLInputElement).value).toBe('127.0.0.1');
  expect((screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement).disabled).toBe(false);
});

it('downloads both texts verbatim with CRLF and never imports when the checkbox is off', async () => {
  const close = await open();
  const frozen = structuredClone(proposal);
  await act(async () => { fireEvent.click(screen.getByRole('checkbox', { name: 'Also create these lists in the interface' })); });
  await click('Export');
  expect(state.download.mock.calls).toEqual(frozen.files.map(f => [f.content, f.fileName]));
  expect(frozen.files.every(f => f.content.includes('\r\n') && !/(?<!\r)\n/.test(f.content))).toBe(true);
  expect(imports()).toEqual([]); expect(close).toHaveBeenCalledOnce();
});

it('downloads before sequential imports with explicit Receive for the sender and Send for the receiver', async () => {
  let finish!: (value: unknown) => void;
  applyImport = () => imports().length === 1 ? new Promise(resolve => { finish = resolve; }) : imported;
  const close = await open();
  const frozen = structuredClone(proposal);
  await click('Export');
  expect(state.download).toHaveBeenCalledTimes(2); expect(imports()).toHaveLength(1);
  expect((screen.getByRole('textbox', { name: 'Sender list ID' }) as HTMLInputElement).disabled).toBe(true);
  expect(imports()[0]).toMatchObject({ targetInterfaceId: 'cell', direction: 'Receive', allowWebToPlc: true });
  expect(execute.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(state.download.mock.invocationCallOrder[1]);
  // Mutating the command's original result while the import is pending cannot change the operation.
  proposal.files[1].content = 'changed'; proposal.files[1].signals[0].name = 'Changed';
  target().allowWebToPlc = false;
  await act(async () => { finish(imported); });
  expect(imports().map(a => a.direction)).toEqual(['Receive', 'Send']);
  expect(imports()[1].allowWebToPlc).toBe(false);
  expect(imports().map(a => a.signals)).toEqual(frozen.files.map(f => f.signals));
  expect(state.download.mock.calls).toEqual(frozen.files.map(f => [f.content, f.fileName]));
  expect(close).toHaveBeenCalledOnce();
});

it('stops at the first import error, then retries pending imports without more downloads', async () => {
  applyImport = () => ({ ok: false, reason: 'Import refused' });
  await open(); await click('Export');
  expect(imports()).toHaveLength(1); expect(screen.getByText(/Import refused/)).toBeTruthy();
  expect(state.download).toHaveBeenCalledTimes(2);
  applyImport = () => imported;
  await click('Retry');
  expect(imports().map(a => a.direction)).toEqual(['Receive', 'Receive', 'Send']);
  expect(state.download).toHaveBeenCalledTimes(2);
});

it('retries only the second import with the frozen layout after the first succeeded', async () => {
  applyImport = args => args.direction === 'Send' ? { ok: false, reason: 'Receiver refused' } : imported;
  await open(); const frozen = structuredClone(proposal);
  await click('Export');
  expect(imports().map(a => a.direction)).toEqual(['Receive', 'Send']);
  expect(screen.getByText(/1 of 2 lists created/)).toBeTruthy();
  proposal.files[1].signals[0].protocolAddress = '9/0:BOOL';
  applyImport = () => imported;
  await click('Retry');
  expect(imports().map(a => a.direction)).toEqual(['Receive', 'Send', 'Send']);
  expect(imports()[2].signals).toEqual(frozen.files[1].signals);
  expect(state.download).toHaveBeenCalledTimes(2);
});

it('resumes destination and replacement decisions with complete args and no repeated downloads', async () => {
  state.base = { kind: 'document', documentId: 'model', path: 'model.glb' } as ReturnType<typeof getOpenDocumentBase>;
  applyImport = args => !args.destination ? { ok: true, value: { decision: 'destination-required', suggestedFile: 'model.connect.json', readOnly: false } }
    : !args.replaceGatewayConfig ? { ok: true, value: { decision: 'replace-required', readOnly: false } } : imported;
  await open(); await click('Export');
  await click('Save in project');
  expect(imports()[1]).toMatchObject({ destination: 'project', document: 'model', targetInterfaceId: 'cell', direction: 'Receive', allowWebToPlc: true });
  await click('Replace');
  expect(imports().map(a => a.direction)).toEqual(['Receive', 'Receive', 'Receive', 'Send']);
  expect(imports()[3]).toMatchObject({ destination: 'project', replaceGatewayConfig: true });
  expect(state.download).toHaveBeenCalledTimes(2);
});

it('refuses a document change before downloads and while resuming a decision', async () => {
  await open();
  state.base = { kind: 'document', documentId: 'other', path: 'other.glb' } as ReturnType<typeof getOpenDocumentBase>;
  await click('Export');
  expect(state.download).not.toHaveBeenCalled(); expect(imports()).toEqual([]);
  expect(screen.getByText(/The open CONNECT document changed/)).toBeTruthy();
  state.base = null;
  applyImport = () => ({ ok: true, value: { decision: 'destination-required', suggestedFile: 'model.connect.json', readOnly: false } });
  await click('Export');
  state.base = { kind: 'document', documentId: 'other', path: 'other.glb' } as ReturnType<typeof getOpenDocumentBase>;
  await click('Keep on CONNECT');
  expect(imports()).toHaveLength(1); expect(state.download).toHaveBeenCalledTimes(2);
});

it('reports all same-interface address collisions before any download after changing IDs', async () => {
  target().signals = [{ name: 'Cell.Flag', protocolAddress: '1/0:BOOL' }, { name: 'Cell.Ready', protocolAddress: '2/0:BOOL' }] as ConnectInterface['signals'];
  await open();
  await edit('Sender list ID', '3'); await edit('Receiver list ID', '4');
  await click('Export');
  expect(screen.getByText(/Signal name collision: Cell.Flag.*Signal name collision: Cell.Ready\./s)).toBeTruthy();
  expect(state.download).not.toHaveBeenCalled(); expect(imports()).toEqual([]);
});

it('checks list IDs before downloading and collisions again before each import', async () => {
  await open();
  target().udp!.nvlLists = [{ listId: 1, direction: 'Send' }] as never;
  await click('Export');
  expect(screen.getByText(/List ID 1 already belongs to the other direction/)).toBeTruthy();
  expect(state.download).not.toHaveBeenCalled();
  target().udp!.nvlLists = [];
  applyImport = () => {
    target().signals = [{ name: 'Cell.Ready', protocolAddress: '9/0:BOOL' }] as ConnectInterface['signals'];
    return imported;
  };
  await click('Export');
  expect(imports()).toHaveLength(1); expect(state.download).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/Signal name collision: Cell.Ready/)).toBeTruthy();
});

it('checks collisions after downloads before the first import', async () => {
  await open();
  state.download.mockImplementationOnce(() => {
    target().signals = [{ name: 'Cell.Flag', protocolAddress: '9/0:BOOL' }] as ConnectInterface['signals'];
  });
  await click('Export');
  expect(state.download).toHaveBeenCalledTimes(2); expect(imports()).toEqual([]);
  expect(screen.getByText(/Signal name collision: Cell.Flag/)).toBeTruthy();
});

it('refuses changed saved ports rather than downloading a stale preview', async () => {
  await open();
  target().udp!.remotePort = 1302;
  await click('Export');
  expect(state.download).not.toHaveBeenCalled(); expect(imports()).toEqual([]);
  expect(screen.getByText(/The saved interface settings changed/)).toBeTruthy();
});

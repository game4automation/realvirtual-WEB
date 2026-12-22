// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from 'vitest';
import type { ConnectInterface } from '../src/core/hmi/connect-types';
import type { ModelPlcSignal } from '../src/core/import/rv-plc-automap';
const state = vi.hoisted(() => ({ interfaces: [] as ConnectInterface[], model: [] as ModelPlcSignal[], write: vi.fn(), prepare: vi.fn(), update: vi.fn(), add: vi.fn(),
  needsTerms: false, acceptTerms: true, askedTerms: [] as string[] }));
// Deferred terms (quiet onboarding): settled unless a test flips needsTerms/acceptTerms.
vi.mock('../src/core/hmi/usage-gate', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/usage-gate')>(),
  needsTermsForAction: () => state.needsTerms,
  requireTermsForAction: async (action: string) => { state.askedTerms.push(action); return state.acceptTerms; },
}));
vi.mock('../src/core/hmi/connect-nvl-write', () => ({ importCodesysNvl: state.write }));
vi.mock('../src/core/hmi/connect-file-sync', () => ({ connectInterfaceCreateImpl: { enabled: () => true, run: state.prepare } }));
vi.mock('../src/core/import/rv-plc-automap', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/import/rv-plc-automap')>(), collectModelPlcSignals: () => state.model,
}));
vi.mock('../src/core/hmi/connect-state', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-state')>(),
  getConnectSnapshot: () => ({ interfaces: state.interfaces }), gatewaySupportsNvl: () => true,
}));
vi.mock('../src/core/hmi/connect-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-store')>(), updateInterface: state.update, addInterface: state.add,
}));
import { connectNvlExportImpl } from '../src/core/hmi/connect-nvl-export-command';
import { validateNvlImport } from '../src/core/hmi/connect-nvl-command';
import { createConnectCommandDescriptors, CONNECT_COMMAND_IDS } from '../src/core/hmi/connect-commands';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

const ctx = { viewer: {} } as never;
const args = { interfaceId: 'cell' };
const target = () => state.interfaces[0];
const descriptor = () => createConnectCommandDescriptors().find(d => d.id === 'connect.nvlExport')!;
beforeEach(() => {
  vi.clearAllMocks();
  state.needsTerms = false; state.acceptTerms = true; state.askedTerms = [];
  state.interfaces = [{ id: 'cell', name: 'Cell', type: 'Udp', signals: [], udp: { framing: 'CodesysNvl', localPort: 1203, remotePort: 1202, remoteHost: '127.0.0.1', nvlLists: [] } } as unknown as ConnectInterface];
  state.model = [{ name: 'Cell.Run', localName: 'Run', type: 'PLCOutputBool' }, { name: 'Cell.Ready', localName: 'Ready', type: 'PLCInputBool' }];
});

it('declares a lazy read command without a macro or menu binding', async () => {
  const d = descriptor();
  expect(commandClassOf(d)).toBe('read');
  expect(d.readOnly).toBe(true); expect(d.macro).toBe(false); expect(d.destructive).not.toBe(true);
  expect(d.eagerImpl).toBeUndefined(); expect(d.mcp).toBeUndefined();
  expect(CONNECT_COMMAND_IDS).toContain(d.id);
  expect(await d.impl()).toBe(connectNvlExportImpl);
  expect(d.argsSchema).toEqual({ interfaceId: 'string', floatType: 'string', senderAddress: 'string', listIdPlcToTwin: 'number', listIdTwinToPlc: 'number', intervalMs: 'number', exclude: 'object' });
});
it('returns both texts and proposals through the registry without calling configuration write helpers', async () => {
  const registry = new CommandRegistry(); for (const d of createConnectCommandDescriptors()) registry.register(d);
  registry.attachViewer({} as never);
  const before = JSON.stringify(state);
  const result = await registry.execute('connect.nvlExport', args, { origin: 'ui' });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  const value = result.value as Awaited<ReturnType<typeof connectNvlExportImpl.run>>;
  expect(value.files).toHaveLength(2);
  expect(value.files.map(f => f.signals[0].protocolAddress)).toEqual(['1/0:BOOL', '2/0:BOOL']);
  for (const f of value.files) {
    expect(f.content).toContain('<Declarations><![CDATA[VAR_GLOBAL');
    expect(validateNvlImport({ targetInterfaceId: 'cell', direction: f.direction, list: f.list, signals: f.signals, allowWebToPlc: false })).toBeNull();
  }
  expect(JSON.stringify(state)).toBe(before);
  for (const helper of [state.write, state.prepare, state.update, state.add]) expect(helper).not.toHaveBeenCalled();
});
it('uses only saved framing and ports', async () => {
  const unsavedDraft = { ...target().udp, framing: 'Raw', localPort: 9999, remotePort: 9998 };
  const value = await connectNvlExportImpl.run(ctx, args);
  expect(value.files[0].content).toContain('Name="Port" Value="1203"');
  expect(value.files[1].content).toContain('Name="Port" Value="1202"');
  expect(unsavedDraft.localPort).toBe(9999);
  target().udp!.framing = 'Raw';
  unsavedDraft.framing = 'CodesysNvl';
  expect(connectNvlExportImpl.enabled(ctx, args)).toEqual({ reason: 'Target must be a Udp CODESYS NVL interface.' });
});
it('refuses a missing target and a saved non-NVL interface', () => {
  expect(connectNvlExportImpl.enabled(ctx, { interfaceId: 'missing' })).toEqual({ reason: 'Target must be a Udp CODESYS NVL interface.' });
  target().type = 'S7';
  expect(connectNvlExportImpl.enabled(ctx, args)).toEqual({ reason: 'Target must be a Udp CODESYS NVL interface.' });
});
it('rejects equal IDs, IDs belonging to the opposite direction and oversized options', () => {
  expect(connectNvlExportImpl.enabled(ctx, { ...args, listIdTwinToPlc: 1 })).toEqual({ reason: 'List ID already belongs to the other direction.' });
  target().udp!.nvlLists = [{ listId: 3, direction: 'Send' } as never];
  expect(connectNvlExportImpl.enabled(ctx, { ...args, listIdPlcToTwin: 3, listIdTwinToPlc: 2 })).toEqual({ reason: 'List ID already belongs to the other direction.' });
  expect(connectNvlExportImpl.enabled(ctx, { ...args, intervalMs: 2147483648 })).toEqual({ reason: 'Invalid NVL timing or flags.' });
});
it('reuses one saved list ID per direction and honors export options', async () => {
  target().udp!.nvlLists = [{ listId: 10, direction: 'Receive' }, { listId: 11, direction: 'Send' }] as never;
  state.model[1].type = 'PLCInputFloat';
  const value = await connectNvlExportImpl.run(ctx, { ...args, floatType: 'LREAL', senderAddress: '192.0.2.10', intervalMs: 100, exclude: ['Cell.Run'] });
  expect(value.files).toHaveLength(1);
  expect(value.files[0].signals[0].protocolAddress).toBe('11/0:LREAL');
  expect(value.files[0].list.intervalMs).toBe(100);
});
it('requires a sender target for a non-loopback remote host', () => {
  target().udp!.remoteHost = '192.0.2.1';
  expect(connectNvlExportImpl.enabled(ctx, args)).toEqual({ reason: 'Sender target address must be a host name or IP address.' });
});
it('reports all collisions across interfaces and lists, while allowing replacement of the same list', async () => {
  target().signals = [{ name: 'Cell.Run', protocolAddress: '1/0:BOOL' }, { name: 'Cell.Ready', protocolAddress: '2/0:BOOL' }] as never;
  expect(connectNvlExportImpl.enabled(ctx, args)).toBe(true);
  expect(connectNvlExportImpl.enabled(ctx, { ...args, listIdPlcToTwin: 3, listIdTwinToPlc: 4 })).toEqual({ reason: 'Signal name collision: Cell.Run.\nSignal name collision: Cell.Ready.' });
  state.interfaces.push({ id: 'other', signals: [{ name: 'Cell.Run' }] } as ConnectInterface);
  expect(connectNvlExportImpl.enabled(ctx, args)).toEqual({ reason: 'Signal name collision: Cell.Run.' });
  await expect(Promise.resolve().then(() => connectNvlExportImpl.run(ctx, args))).rejects.toThrow('Signal name collision: Cell.Run.');
  for (const helper of [state.write, state.prepare, state.update, state.add]) expect(helper).not.toHaveBeenCalled();
});

it('enabled() reports the proposal reason without terms consent and never asks for it', () => {
  state.needsTerms = true; state.acceptTerms = false;
  // The proposal reasons (also shown as the disabled tooltip), not only the target check.
  expect(connectNvlExportImpl.enabled(ctx, { ...args, listIdTwinToPlc: 1 })).toEqual({ reason: 'List ID already belongs to the other direction.' });
  expect(connectNvlExportImpl.enabled(ctx, { ...args, intervalMs: 2147483648 })).toEqual({ reason: 'Invalid NVL timing or flags.' });
  expect(connectNvlExportImpl.enabled(ctx, args)).toBe(true);
  expect(state.askedTerms).toEqual([]);
});

it('run() without terms consent asks once and refuses before computing or exporting anything', async () => {
  state.needsTerms = true; state.acceptTerms = false;
  await expect(connectNvlExportImpl.run(ctx, args)).rejects.toThrow('Terms of use not accepted.');
  expect(state.askedTerms).toEqual(['Export NVL configuration']);
  expect(state.write).not.toHaveBeenCalled(); expect(state.update).not.toHaveBeenCalled(); expect(state.add).not.toHaveBeenCalled();
  state.acceptTerms = true; state.askedTerms = [];
  await expect(connectNvlExportImpl.run(ctx, args)).resolves.toBeTruthy();
  expect(state.askedTerms).toEqual(['Export NVL configuration']);
});

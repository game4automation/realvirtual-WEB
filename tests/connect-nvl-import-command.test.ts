import { beforeEach, it, expect, vi } from 'vitest';
const state = vi.hoisted(() => ({ capable: true, interfaces: [] as any[], model: [] as any[], decision: { created: true, preparedContext: 0 } as any, write: vi.fn(), prepare: vi.fn(), refusal: '' }));
vi.mock('../src/core/hmi/connect-file-sync', () => ({ connectInterfaceCreateImpl: { enabled: () => state.refusal ? {reason:state.refusal} : true, run: async (_ctx:unknown, args:unknown) => { state.prepare(args); return state.decision; } } }));
// connect-state also reaches this module through rv-signal-reconcile (normaliseTagName).
vi.mock('../src/core/import/rv-plc-automap', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/import/rv-plc-automap')>(),
  collectModelPlcSignals: () => state.model,
}));
vi.mock('../src/core/hmi/connect-nvl-write', () => ({ importCodesysNvl: state.write }));
// Eager commands read state directly; the lazy NVL command gets the same exports via the barrel.
vi.mock('../src/core/hmi/connect-state', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-state')>(),
  getConnectSnapshot: () => ({ interfaces: state.interfaces }),
  gatewaySupportsNvl: () => state.capable,
  discoveredSignalWireType: (_d: string, _t: string, model?: string) => model ?? 'PLCOutputInt',
}));
import { validateNvlImport, connectNvlImportImpl } from '../src/core/hmi/connect-nvl-command';
import { createConnectCommandDescriptors } from '../src/core/hmi/connect-commands';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
const args = { targetInterfaceId: null, direction: 'Receive' as const, list: { name: 'GVL', listId: 1, direction: 'Receive' as const, pack: true, totalBytes: 2, itemSizes: [2], intervalMs: 50, minGapMs: 20, onChange: false, timeoutMs: 1000 }, signals: [{ name: 'Value', type: 'PLCOutputInt', dataType: 'INT', protocolAddress: '1/0:INT', record: false }], allowWebToPlc: false };
beforeEach(() => { state.refusal = ''; state.capable = true; state.interfaces = []; state.model = []; state.decision = { created: true, preparedContext: 0 }; state.write.mockClear(); state.prepare.mockClear(); });
it('refuses invalid elementary layouts before lease mutation', () => { expect(validateNvlImport({ ...args, list: { ...args.list, itemSizes: [257] } })).toMatch(/layout/); expect(state.prepare).not.toHaveBeenCalled(); });
it('refuses unavailable targets and unsupported gateways', () => { expect(validateNvlImport({ ...args, targetInterfaceId: 'missing' })).toMatch(/Target/); state.capable = false; expect(validateNvlImport(args)).toMatch(/CONNECT/); });
it('refuses list IDs assigned to the other direction and name collisions', () => {
  state.interfaces = [{ id: 'nvl', type: 'Udp', udp: { framing: 'CodesysNvl', nvlLists: [{ ...args.list, direction: 'Send' }] }, signals: [] }];
  expect(validateNvlImport({ ...args, targetInterfaceId: 'nvl' })).toMatch(/other direction/);
  state.interfaces = [{ id: 'other', type: 'Udp', signals: [{ name: 'Value', protocolAddress: '2/0:INT' }] }]; expect(validateNvlImport(args)).toMatch(/collision/);
});
it.each(['destination-required', 'replace-required'])('returns %s without importing', async decision => { state.decision = { decision }; expect(await connectNvlImportImpl.run({ viewer: {} } as never, args)).toEqual({ decision }); expect(state.write).not.toHaveBeenCalled(); });
it('preserves model type and direction and reports the conflict', async () => {
  state.model = [{ name: 'Value', type: 'PLCInputFloat' }];
  const result = await connectNvlImportImpl.run({ viewer: {} } as never, args);
  expect(result).toEqual({ imported: true, conflicts: ['Value: model PLCInputFloat, imported PLCOutputInt'] });
  expect(state.write.mock.calls[0][0].signals[0].type).toBe('PLCInputFloat');
});
it('dispatches the destructive command through the registry', async () => {
  const registry = new CommandRegistry(); for (const desc of createConnectCommandDescriptors()) registry.register(desc);
  registry.attachViewer({} as never);
  const result = await registry.execute('connect.nvlImport', args, { origin: 'ui' });
  expect(result.ok).toBe(true); expect(state.write).toHaveBeenCalledOnce(); expect(registry.get('connect.nvlImport')?.destructive).toBe(true);
});

it('propagates the document lease read-only refusal before running', () => {
  state.refusal = 'Project is read-only.';
  expect(connectNvlImportImpl.enabled({viewer:{}} as never,args)).toEqual({reason:'Project is read-only.'});
  expect(state.prepare).not.toHaveBeenCalled();
  expect(state.write).not.toHaveBeenCalled();
});

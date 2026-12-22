import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { _resetConnectStore, fetchInterfaces, getConnectSnapshot, UDP_SETTINGS_DEFAULTS } from '../src/core/hmi/connect-store';
import { importCodesysNvl } from '../src/core/hmi/connect-nvl-write';
const list = { name: 'GVL', listId: 1, direction: 'Receive' as const, pack: true, totalBytes: 2, itemSizes: [2], intervalMs: 50, minGapMs: 20, onChange: false, timeoutMs: 1000 };
beforeEach(() => _resetConnectStore()); afterEach(() => { vi.unstubAllGlobals(); _resetConnectStore(); });
it('replaces only the selected list while preserving unknown UDP settings', async () => {
  let current = { id: 'nvl', type: 'Udp', enabled: false, allowWebToPlc: false, updateCycleMs: 20, udp: { ...UDP_SETTINGS_DEFAULTS, framing: 'CodesysNvl', futureField: 42, nvlLists: [list, { ...list, listId: 2 }] }, signals: [{ name: 'Old', protocolAddress: '1/0:INT', type: 'PLCOutputInt', record: false }, { name: 'Kept', protocolAddress: '2/0:INT', type: 'PLCOutputInt', record: false }] };
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => { if (init?.method === 'PUT') current = JSON.parse(String(init.body)); return new Response(JSON.stringify(init?.method === 'PUT' ? {} : [current]), { headers: { 'Content-Type': 'application/json' } }); }));
  await fetchInterfaces();
  await importCodesysNvl({ targetInterfaceId: 'nvl', list, signals: [{ name: 'New', protocolAddress: '1/0:INT', dataType: 'INT', type: 'PLCOutputInt', record: false }], allowWebToPlc: false, preparedContext: 0 });
  expect(current.signals.map(s => s.name)).toEqual(['Kept', 'New']); expect(current.udp.futureField).toBe(42); expect(current.udp.nvlLists).toHaveLength(2);
  expect(getConnectSnapshot().interfaces[0].signals.map(s => s.name)).toEqual(['Kept', 'New']);
});
it('creates a disabled NVL interface with the CONNECT preset defaults and imported signals', async () => {
  let body: any;
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') body = JSON.parse(String(init.body));
    return new Response(JSON.stringify(init?.method === 'POST' ? body : []), { headers: { 'Content-Type': 'application/json' } });
  }));
  await importCodesysNvl({ targetInterfaceId: null, list, signals: [{ name: 'Value', protocolAddress: '1/0:INT', dataType: 'INT', type: 'PLCOutputInt', record: false }], allowWebToPlc: true, preparedContext: 0 });
  expect(body).toMatchObject({ id: 'codesys-nvl-1', type: 'Udp', enabled: false, updateCycleMs: 10, allowWebToPlc: true, udp: { framing: 'CodesysNvl', localPort: 1202, remotePort: 1202, nvlLists: [list] } });
  expect(body.signals[0].protocolAddress).toBe('1/0:INT');
});

// SPDX-License-Identifier: AGPL-3.0-only
import { getConnectSnapshot, gatewaySupportsNvl, discoveredSignalWireType, type NvlListConfig } from './connect-store';
import { importCodesysNvl } from './connect-nvl-write';
import { connectInterfaceCreateImpl, type ConnectInterfaceCreateArgs } from './connect-file-sync';
import { collectModelPlcSignals } from '../import/rv-plc-automap';
import type { UdpImportSignal } from '../import/sew-symbol-table';
import type { CommandImpl } from './rv-command-registry';
export interface ConnectNvlImportArgs extends ConnectInterfaceCreateArgs {
  targetInterfaceId: string | null;
  direction: 'Receive' | 'Send';
  list: NvlListConfig;
  signals: UdpImportSignal[];
  allowWebToPlc: boolean;
}
export function validateNvlImport(args: ConnectNvlImportArgs): string | null {
  if (!gatewaySupportsNvl()) return 'CONNECT >= 1.11 needed for CODESYS NVL.';
  if (!args || !['Receive', 'Send'].includes(args.direction)) return 'direction must be Receive or Send.';
  const l = args.list;
  if (!l || !Number.isInteger(l.listId) || l.listId < 0 || l.listId > 65535 || l.direction !== args.direction) return 'Invalid NVL list ID or direction.';
  if (!Array.isArray(l.itemSizes) || !l.itemSizes.length || l.itemSizes.some(n => !Number.isInteger(n) || n < 1 || n > 256) || l.itemSizes.reduce((a, b) => a + b, 0) !== l.totalBytes || l.totalBytes > 65535) return 'Invalid NVL elementary layout.';
  if ([l.intervalMs, l.minGapMs, l.timeoutMs].some(n => !Number.isSafeInteger(n) || n < 0 || n > 2147483647) || typeof l.pack !== 'boolean' || typeof l.onChange !== 'boolean') return 'Invalid NVL timing or flags.';
  const target = getConnectSnapshot().interfaces.find(i => i.id === args.targetInterfaceId);
  if (args.targetInterfaceId !== null && (!target || target.type !== 'Udp' || target.udp?.framing !== 'CodesysNvl')) return 'Target must be a Udp CODESYS NVL interface.';
  if (target?.udp?.nvlLists?.some(other => other.listId === l.listId && other.direction !== l.direction)) return 'List ID already belongs to the other direction.';
  if (!Array.isArray(args.signals)) return 'signals must be an array.';
  if (typeof args.allowWebToPlc !== 'boolean' || typeof l.name !== 'string') return 'Invalid NVL import arguments.';
  const boundaries = new Map<number, number>(); let offset = 0;
  for (const size of l.itemSizes) { boundaries.set(offset, size); offset += size; }
  const names = new Set<string>();
  for (const s of args.signals) {
    if (!s || typeof s.name !== 'string' || !s.name.trim() || names.has(s.name)) return 'Duplicate or empty signal name.';
    names.add(s.name);
    const address = /^(\d+)\/(\d+):(BOOL|BYTE|SINT|USINT|WORD|INT|UINT|DWORD|DINT|UDINT|REAL|LREAL|TIME|W?STRING\([1-9]\d*\))$/.exec(s.protocolAddress ?? '');
    if (!address || +address[1] !== l.listId) return `Invalid list address for ${s.name}.`;
    const wire = address[3];
    const string = /^(W?STRING)\((\d+)\)$/.exec(wire);
    const size = string ? (+string[2] + 1) * (string[1] === 'WSTRING' ? 2 : 1) : ({ BOOL: 1, BYTE: 1, SINT: 1, USINT: 1, WORD: 2, INT: 2, UINT: 2, DWORD: 4, DINT: 4, UDINT: 4, REAL: 4, LREAL: 8, TIME: 4 } as Record<string, number>)[wire];
    if (boundaries.get(+address[2]) !== size || s.dataType !== wire) return `Invalid elementary address for ${s.name}.`;
    const expected = `PLC${args.direction === 'Send' ? 'Input' : 'Output'}${string ? 'Text' : wire === 'BOOL' ? 'Bool' : ['REAL', 'LREAL'].includes(wire) ? 'Float' : 'Int'}`;
    if (s.type !== expected) return `Invalid imported signal type for ${s.name}.`;
    if (getConnectSnapshot().interfaces.some(i => i.signals.some(other => other.name === s.name && (i.id !== target?.id || !other.protocolAddress?.startsWith(`${l.listId}/`))))) return `Signal name collision: ${s.name}.`;
  }
  return null;
}
export const connectNvlImportImpl: CommandImpl<ConnectNvlImportArgs, unknown> = {
  enabled: (ctx, args) => { const reason = validateNvlImport(args); return reason ? { reason } : connectInterfaceCreateImpl.enabled(ctx, args); },
  run: async (ctx, args) => {
    const reason = validateNvlImport(args); if (reason) throw new Error(reason);
    const prepared = await connectInterfaceCreateImpl.run(ctx, { document: args.document, destination: args.destination, replaceGatewayConfig: args.replaceGatewayConfig });
    if (!('created' in prepared)) return prepared;
    const refreshedReason = validateNvlImport(args); if (refreshedReason) throw new Error(refreshedReason);
    const modelTypes = new Map<string, string>();
    const model = collectModelPlcSignals(ctx.viewer);
    for (const s of model) if (s.localName) modelTypes.set(s.localName, s.type);
    for (const s of model) modelTypes.set(s.name, s.type);
    const conflicts: string[] = [];
    const signals = args.signals.map(s => {
      const type = discoveredSignalWireType(args.direction === 'Send' ? 'input' : 'output', s.dataType, modelTypes.get(s.name));
      if (type !== s.type) conflicts.push(`${s.name}: model ${type}, imported ${s.type}`);
      return { ...s, type };
    });
    await importCodesysNvl({ ...args, signals, preparedContext: prepared.preparedContext });
    return { imported: true, conflicts };
  },
};

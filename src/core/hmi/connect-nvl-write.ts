// SPDX-License-Identifier: AGPL-3.0-only
import { getConnectSnapshot, addInterface, updateInterface, nextInterfaceId, UDP_SETTINGS_DEFAULTS, type ConnectInterface, type UdpSettings, type NvlListConfig } from './connect-store';
import { connectDocumentContext, usesDocumentLease } from './connect-document-lease';
import type { UdpImportSignal } from '../import/sew-symbol-table';

/** Atomic list replacement; callers prepare the document lease before writing. */
export async function importCodesysNvl(params: { targetInterfaceId: string | null; list: NvlListConfig; signals: UdpImportSignal[]; allowWebToPlc: boolean; preparedContext: number }): Promise<void> {
  if (usesDocumentLease() && params.preparedContext !== connectDocumentContext()) throw new Error('The open CONNECT document changed.');
  const existing = getConnectSnapshot().interfaces.find(i => i.id === params.targetInterfaceId);
  if (params.targetInterfaceId !== null && !existing) throw new Error('Target interface no longer exists.');
  const udp: UdpSettings = { ...UDP_SETTINGS_DEFAULTS, ...existing?.udp, framing: 'CodesysNvl',
    nvlLists: [...(existing?.udp?.nvlLists ?? []).filter(l => l.listId !== params.list.listId), params.list] };
  const signals = [...(existing?.signals ?? []).filter(s => !s.protocolAddress?.startsWith(`${params.list.listId}/`)), ...params.signals];
  if (existing) await updateInterface(existing.id, { udp, signals });
  else await addInterface({ id:nextInterfaceId('Udp','CODESYS-NVL'), type:'Udp', enabled:false, udp:{ ...udp, localPort:1202, remotePort:1202 }, allowWebToPlc:params.allowWebToPlc, updateCycleMs:10, signals } as Omit<ConnectInterface,'id' | 'signals'>, params.preparedContext);
}

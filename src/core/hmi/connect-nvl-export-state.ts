// SPDX-License-Identifier: AGPL-3.0-only
import { gvlIdentifiers } from '../import/codesys-gvl-identifiers';
import type { ModelPlcSignal } from '../import/rv-plc-automap';
import type { GvlExportFile } from '../import/codesys-gvl-export';
import type { ConnectInterface, UdpSettings } from './connect-types';

export const isNvlLoopback = (host: string) => /^(localhost|127(?:\.\d+){3}|\[?::1\]?)$/i.test(host);

/** Report every collision, including names assigned to another list on this interface. */
export function nvlExportCollisions(files: GvlExportFile[], interfaces: ConnectInterface[], targetId: string): string[] {
  const target = interfaces.find(i => i.id === targetId);
  if (!target || target.type !== 'Udp' || target.udp?.framing !== 'CodesysNvl') return ['Target must be a Udp CODESYS NVL interface.'];
  const reasons: string[] = [];
  for (const file of files) {
    if (target.udp.nvlLists?.some(l => l.listId === file.list.listId && l.direction !== file.direction)) reasons.push(`List ID ${file.list.listId} already belongs to the other direction.`);
    for (const signal of file.signals) {
      if (interfaces.some(i => i.signals.some(s => s.name === signal.name && (i.id !== targetId || !s.protocolAddress?.startsWith(`${file.list.listId}/`))))) reasons.push(`Signal name collision: ${signal.name}.`);
    }
  }
  return [...new Set(reasons)];
}

/** These settings must still describe the downloaded files when an import resumes. */
export function nvlExportNetwork(udp: UdpSettings | undefined): string {
  if (!udp) return '';
  return JSON.stringify(Object.entries(udp).filter(([key]) => key !== 'nvlLists').sort(([a], [b]) => a.localeCompare(b)));
}

export function nvlExportRejections(model: ModelPlcSignal[], interfaces: ConnectInterface[], targetId: string, exclude: string[]): Map<string, string> {
  const reasons = new Map<string, string>();
  for (const s of model) {
    if (!/^PLC(?:Input|Output)(?:Bool|Int|Float)$/.test(s.type)) reasons.set(s.name, `Unsupported signal type ${s.type}; only Bool, Int and Float (BOOL/DINT/REAL/LREAL) can be exported.`);
    else if (interfaces.some(i => i.id !== targetId && i.signals.some(other => other.name === s.name))) reasons.set(s.name, 'Signal already belongs to another interface.');
  }
  for (const prefix of ['PLCOutput', 'PLCInput']) {
    const group = model.filter(s => s.type.startsWith(prefix) && !reasons.has(s.name) && !exclude.includes(s.name));
    const identifiers = gvlIdentifiers(group);
    for (const s of group) if (!identifiers.has(s.name)) reasons.set(s.name, 'Identifier collides with another selected signal (case-insensitive).');
  }
  return reasons;
}

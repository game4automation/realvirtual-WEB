// SPDX-License-Identifier: AGPL-3.0-only
import { parseCodesysNvl } from './codesys-nvl';
import { parseCommentAddress, type ModelPlcSignal } from './rv-plc-automap';
import type { NvlListConfig } from '../hmi/connect-types';
import type { UdpImportSignal } from './sew-symbol-table';
import { gvlIdentifier, gvlIdentifiers } from './codesys-gvl-identifiers';
import { assertXmlText, PROVISIONAL_GVL_FORMAT, serializeGvl } from './codesys-gvl-serializer';

export interface GvlExportOptions {
  interfaceName: string;
  floatType: 'REAL' | 'LREAL';
  listIdPlcToTwin: number;
  listIdTwinToPlc: number;
  intervalMs: number;
  minGapMs: number;
  senderAddress: string;
  senderPort: number;
  receiverPort: number;
  exclude: string[];
  pack?: boolean;
}
export interface GvlSegment { subIndex: number; offset: number; length: number; items: number }
export interface GvlExportFile {
  direction: NvlListConfig['direction'];
  fileName: string;
  content: string;
  list: NvlListConfig;
  signals: UdpImportSignal[];
  identifiers: { name: string; identifier: string }[];
  segments: GvlSegment[];
  telegramCount: number;
}
export interface GvlExportResult { files: GvlExportFile[]; notices: string[]; format: string }

export function validateGvlExportOptions(options: GvlExportOptions): void {
  if (!options || [options.listIdPlcToTwin, options.listIdTwinToPlc].some(id => !Number.isInteger(id) || id < 0 || id > 65535)) throw new Error('Invalid NVL list ID or direction.');
  if (options.listIdPlcToTwin === options.listIdTwinToPlc) throw new Error('List ID already belongs to the other direction.');
  if ([options.intervalMs, options.minGapMs].some(n => !Number.isSafeInteger(n) || n < 0 || n > 2147483647) || options.intervalMs < 1 || (options.pack !== undefined && typeof options.pack !== 'boolean')) throw new Error('Invalid NVL timing or flags.');
  if ([options.senderPort, options.receiverPort].some(n => !Number.isInteger(n) || n < 1 || n > 65535)) throw new Error('UDP port must be in 1..65535.');
  if (typeof options.interfaceName !== 'string' || !options.interfaceName.trim() || /[\r\n\t]/.test(options.interfaceName)) throw new Error('Interface name must be non-empty and single-line.');
  assertXmlText(options.interfaceName);
  if (!['REAL', 'LREAL'].includes(options.floatType)) throw new Error('floatType must be REAL or LREAL.');
  if (typeof options.senderAddress !== 'string' || !options.senderAddress.trim() || /[\s/<>"'&?#@]/.test(options.senderAddress)) throw new Error('Sender target address must be a host name or IP address.');
  try { new URL(`http://${options.senderAddress.includes(':') && !options.senderAddress.startsWith('[') ? `[${options.senderAddress}]` : options.senderAddress}`); }
  catch { throw new Error('Sender target address must be a host name or IP address.'); }
  if (!Array.isArray(options.exclude) || options.exclude.some(name => typeof name !== 'string')) throw new Error('exclude must be an array of signal names.');
}

/** Mirror NvlSegmenter: offsets refer to the continuous image, segments never split an item. */
function segments(list: NvlListConfig): GvlSegment[] {
  const result: GvlSegment[] = [];
  let offset = 0;
  for (const size of list.itemSizes) {
    let segment = result.at(-1);
    if (!segment || !list.pack || segment.length + size > 256) {
      segment = { subIndex: result.length, offset, length: 0, items: 0 }; result.push(segment);
    }
    segment.length += size; segment.items++; offset += size;
  }
  return result;
}

/** Build a proposal from model signals without applying CONNECT configuration. */
export function buildGvlExport(signals: readonly ModelPlcSignal[], options: GvlExportOptions): GvlExportResult {
  validateGvlExportOptions(options);
  const excluded = new Set(options.exclude), selected = signals.filter(s => !excluded.has(s.name));
  if (!selected.length) throw new Error('No PLC signals selected.');
  const names = new Set<string>();
  const rejected: string[] = [];
  for (const s of selected) {
    if (typeof s.name !== 'string' || !s.name.trim() || names.has(s.name)) throw new Error('Duplicate or empty signal name.');
    names.add(s.name);
    if (!/^PLC(?:Input|Output)(?:Bool|Int|Float)$/.test(s.type)) rejected.push(`${s.name}: unsupported signal type ${s.type}; only Bool, Int and Float (BOOL/DINT/REAL/LREAL) can be exported.`);
  }
  if (rejected.length) throw new Error(rejected.join('\n'));
  const files: GvlExportFile[] = [], notices: string[] = [];
  for (const direction of ['Receive', 'Send'] as const) {
    const sender = direction === 'Receive';
    const group = selected.filter(s => s.type.startsWith(sender ? 'PLCOutput' : 'PLCInput'));
    if (!group.length) continue;
    const ids = gvlIdentifiers(group);
    for (const s of group) if (!ids.has(s.name)) notices.push(`${s.name}: omitted because identifier ${gvlIdentifier(s.localName || s.name)} collides with another selected signal (case-insensitive).`);
    const exported = group.filter(s => ids.has(s.name));
    const declarations = exported.flatMap(s => {
      const id = ids.get(s.name)!;
      if (id !== (s.localName || s.name)) notices.push(`${s.name}: exported as ${id}.`);
      const comment = parseCommentAddress(s.comment)?.text ?? s.comment ?? '';
      const type = s.type.endsWith('Bool') ? 'BOOL' : s.type.endsWith('Int') ? 'DINT' : options.floatType;
      return [...(comment ? comment.split(/\r\n|\r|\n/).map(line => `\t// ${line}`) : []), `\t${id} : ${type};`];
    });
    const suffix = sender ? 'PlcToTwin' : 'TwinToPlc';
    const listName = `${options.interfaceName}_${suffix}`;
    const content = serializeGvl(listName, sender ? options.listIdPlcToTwin : options.listIdTwinToPlc, declarations, sender, options);
    // The explicit direction proves layout equality only; the parser does not recover network settings or model names.
    const parsed = parseCodesysNvl(content, '', direction);
    if (!parsed.list.itemSizes.length || parsed.signals.length !== exported.length) throw new Error('Invalid NVL elementary layout.');
    files.push({ direction, fileName: `${listName.replace(/[^A-Za-z0-9_-]/g, '_')}.gvl`, content, list: parsed.list,
      signals: parsed.signals.map((s, i) => ({ ...s, name: exported[i].name })),
      identifiers: exported.map(s => ({ name: s.name, identifier: ids.get(s.name)! })), segments: segments(parsed.list), telegramCount: parsed.telegramCount });
  }
  return { files, notices, format: PROVISIONAL_GVL_FORMAT };
}

// SPDX-License-Identifier: AGPL-3.0-only
import type { NvlListConfig } from '../hmi/connect-store';
import type { UdpImportSignal } from './sew-symbol-table';

const sizes: Record<string, number> = { BOOL: 1, BYTE: 1, SINT: 1, USINT: 1, WORD: 2, INT: 2, UINT: 2, DWORD: 4, DINT: 4, UDINT: 4, REAL: 4, TIME: 4, LREAL: 8, LINT: 8, ULINT: 8, LWORD: 8, LTIME: 8, DATE: 4, TOD: 4, DT: 4 };
const reserved = new Set(['LINT', 'ULINT', 'LWORD', 'LTIME', 'DATE', 'TOD', 'DT']);
/** Strip IEC comments while preserving quoted initial values, including nested comments. */
function clean(text: string): string {
  let out = '', depth = 0, quote = '';
  for (let i = 0;i < text.length;i++) {
    const pair = text.slice(i, i + 2), char = text[i];
    if (depth) {
      if (pair === '(*') { depth++; i++; }
      else if (pair === '*)') { depth--; i++; }
      continue;
    }
    if (quote) {
      out += char;
      if (char === '$' && i + 1 < text.length) out += text[++i];
      else if (char === quote) {
        if (text[i + 1] === quote) out += text[++i]; else quote = '';
      }
      continue;
    }
    if (char === "'" || char === '"') { quote = char; out += char; }
    else if (pair === '(*') { depth++; i++; out += ' '; }
    else if (pair === '//') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; }
    else if (char === '{') { while (i < text.length && text[i] !== '}') i++; out += ' '; }
    else out += char;
  }
  if (depth || quote) throw new Error('Unterminated IEC comment or string');
  return out;
}
function statements(text: string): string[] {
  const result: string[] = []; let start = 0, quote = '';
  for (let i = 0;i < text.length;i++) {
    const char = text[i];
    if (quote) {
      if (char === '$') i++;
      else if (char === quote) { if (text[i + 1] === quote) i++; else quote = ''; }
    } else if (char === "'" || char === '"') quote = char;
    else if (char === ';') { result.push(text.slice(start, i)); start = i + 1; }
  }
  result.push(text.slice(start)); return result;
}
function declarations(text: string): [string, string][] {
  return statements(text).filter(s => s.trim()).flatMap(statement => {
    const match = /^\s*([\w\s,]+)\s*:\s*([\s\S]+)$/.exec(statement);
    if (!match) throw new Error(`Invalid declaration: ${statement.trim()}`);
    return match[1].split(',').map(name => [name.trim(), match[2].split(':=')[0].trim()] as [string, string]);
  });
}
function duration(text: string): number {
  const source = text.replace(/^(?:T|TIME)#/i, '').replace(/_/g, '');
  let total = 0, consumed = '';
  for (const m of source.matchAll(/(\d+(?:\.\d+)?)(ms|d|h|m|s)/gi)) { total += Number(m[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]!); consumed += m[0]; }
  if (consumed.toLowerCase() !== source.toLowerCase() || !Number.isSafeInteger(total)) throw new Error(`Invalid IEC duration: ${text}`);
  return total;
}
export function nvlTelegramCount(list: Pick<NvlListConfig, 'pack' | 'itemSizes'>): number {
  let count = 0, bytes = 0;
  for (const size of list.itemSizes) { if (!bytes || !list.pack || bytes + size > 256) { count++; bytes = 0; } bytes += size; }
  return count;
}
/** Parse a CODESYS linked GVL; offsets and segmentation always use elementary items. */
export function parseCodesysNvl(xml: string, types = '', direction: NvlListConfig['direction'] = 'Receive') {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid GVL XML');
  const declaration = doc.querySelector('Declarations');
  if (!declaration) throw new Error('GVL Declarations are missing');
  const get = (name: string, fallback: string) => doc.querySelector(`NetvarSettings > ${name}`)?.textContent?.trim() || fallback;
  const list: NvlListConfig = { name: doc.documentElement.getAttribute('Name') || 'GVL', listId: Number(get('ListIdentifier', '1')), direction, pack: /^true$/i.test(get('Pack', 'True')), totalBytes: 0, itemSizes: [], intervalMs: /^true$/i.test(get('CyclicTransmission', 'True')) ? duration(get('Interval', 'T#50ms')) : 0, onChange: /^true$/i.test(get('TransmissionOnChange', 'False')), minGapMs: duration(get('MinGap', 'T#20ms')), timeoutMs: 1000 };
  if (!Number.isInteger(list.listId) || list.listId < 0 || list.listId > 65535) throw new Error('List ID must be in 0..65535');
  const notices: string[] = [];
  for (const name of ['Checksum', 'Acknowledge']) if (/^true$/i.test(get(name, 'False'))) notices.push(`Switch off ${name} in CODESYS.`);
  let typeSource = types;
  if (types.trim().startsWith('<')) { const td = new DOMParser().parseFromString(types, 'application/xml'); if (td.querySelector('parsererror')) throw new Error('Invalid TYPE declaration XML'); typeSource = Array.from(td.querySelectorAll('Declarations, Single[Name="TextBlobForSerialisation"]')).map(d => d.textContent).join('\n'); }
  const definitions = new Map<string, string>();
  const source = clean(typeSource + '\n' + declaration.textContent);
  for (const m of source.matchAll(/\bTYPE\s+(\w+)\s*:\s*([\s\S]*?)END_TYPE/gi)) definitions.set(m[1].toUpperCase(), m[2].trim().replace(/;\s*$/, ''));
  const signals: UdpImportSignal[] = [];
  function expand(name: string, raw: string, stack: string[] = []) {
    const type = raw.trim().toUpperCase();
    const array = /^ARRAY\s*\[([^\]]+)\]\s+OF\s+([\s\S]+)$/i.exec(raw);
    if (array) {
      const bounds = array[1].split(',').map(s => { const m = /^\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*$/.exec(s); if (!m || +m[2] < +m[1]) throw new Error(`Invalid array bounds for ${name}`); return [+m[1], +m[2]]; });
      const visit = (indices: number[]) => { if (indices.length === bounds.length) { expand(`${name}[${indices.join(',')}]`, array[2], stack); return; } const [lo, hi] = bounds[indices.length]; if (hi - lo > 65535) throw new Error(`Array too large: ${name}`); for (let i = lo;i <= hi;i++) visit([...indices, i]); }; visit([]); return;
    }
    if (/^STRUCT\b/i.test(raw)) { for (const [member, memberType] of declarations(raw.replace(/^STRUCT\s*/i, '').replace(/END_STRUCT\s*$/i, ''))) expand(`${name}.${member}`, memberType, stack); return; }
    if (definitions.has(type)) { if (stack.includes(type)) throw new Error(`Recursive type for ${name}`); const definition = definitions.get(type)!; expand(name, /^\(/.test(definition) ? 'INT' : definition, [...stack, type]); return; }
    const string = /^(W?STRING)(?:\s*\(\s*(\d+)\s*\))?$/.exec(type);
    const canonical = string ? `${string[1]}(${string[2] ?? 80})` : type;
    const size = string ? (Number(string[2] ?? 80) + 1) * (string[1] === 'WSTRING' ? 2 : 1) : sizes[type];
    if (!size) throw new Error(`Unknown type ${raw} for variable ${name}; supply its TYPE declarations.`);
    if (size > 256 || (string && Number(string[2] ?? 80) < 1)) throw new Error(`Elementary item ${name} exceeds supported size (1..256 bytes)`);
    const offset = list.totalBytes; list.totalBytes += size; list.itemSizes.push(size);
    if (list.totalBytes > 65535) throw new Error('NVL TotalBytes exceeds 65535');
    if (reserved.has(type)) { notices.push(`${name}: ${type} reserved (${size} bytes), no signal created.`); return; }
    const kind = string ? 'Text' : type === 'BOOL' ? 'Bool' : ['REAL', 'LREAL'].includes(type) ? 'Float' : 'Int';
    signals.push({ name, protocolAddress: `${list.listId}/${offset}:${canonical}`, dataType: canonical, type: `PLC${direction === 'Send' ? 'Input' : 'Output'}${kind}`, record: false });
  }
  const globals = clean(declaration.textContent ?? '').replace(/\bTYPE\s+[\s\S]*?END_TYPE/gi, '').match(/VAR_GLOBAL(?:\s+(?:CONSTANT|RETAIN|PERSISTENT))?\s+([\s\S]*?)END_VAR/i);
  if (!globals) throw new Error('VAR_GLOBAL declaration is missing');
  for (const [name, type] of declarations(globals[1])) expand(name, type);
  return { list, signals, notices, telegramCount: nvlTelegramCount(list) };
}

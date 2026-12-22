// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Literal compiler vocabulary: deliberately independent of the PLC compiler and lexer. */
export const ST_RESERVED: ReadonlySet<string> = new Set([
  'PROGRAM', 'END_PROGRAM', 'TYPE', 'END_TYPE', 'FUNCTION', 'END_FUNCTION', 'FUNCTION_BLOCK', 'END_FUNCTION_BLOCK',
  'NAMESPACE', 'END_NAMESPACE',
  'VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR_EXTERNAL', 'VAR_GLOBAL', 'VAR_TEMP', 'END_VAR', 'AT',
  'CONSTANT', 'RETAIN', 'PERSISTENT',
  'IF', 'THEN', 'ELSIF', 'ELSE', 'END_IF', 'CASE', 'OF', 'END_CASE',
  'FOR', 'TO', 'BY', 'DO', 'END_FOR', 'WHILE', 'END_WHILE', 'REPEAT', 'UNTIL', 'END_REPEAT',
  'AND', 'OR', 'XOR', 'NOT', 'MOD', 'EXIT', 'CONTINUE', 'RETURN', 'TRUE', 'FALSE',
  'BOOL', 'SINT', 'USINT', 'INT', 'UINT', 'DINT', 'UDINT', 'LINT', 'ULINT',
  'BYTE', 'WORD', 'DWORD', 'LWORD', 'REAL', 'LREAL', 'TIME', 'STRING', 'WSTRING',
]);

export function isStIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !/__|^_+$/.test(value) && !ST_RESERVED.has(value.toUpperCase());
}

/** Explicit point names are strict; commands trim input before calling this helper. */
export function isStPointName(value: string): boolean {
  const parts = value.split('.');
  return parts.length <= 2 && parts.every(isStIdentifier);
}

/** Character normalisation also serves LogicStep's historical PROGRAM-name exception. */
export function normalizeStIdentifier(raw: string): string {
  let value = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_');
  if (!/^[A-Za-z_]/.test(value)) value = '_' + value;
  return value;
}

export function suggestStIdentifier(label: string, fallback = 'Point'): string {
  let value = normalizeStIdentifier(label);
  if (/^_+$/.test(value)) value = isStIdentifier(fallback) ? fallback : 'Point';
  return ST_RESERVED.has(value.toUpperCase()) ? value + '_' : value;
}

export function uniqueStIdentifier(base: string, usedNames: ReadonlySet<string>): string {
  const used = new Set(Array.from(usedNames, name => name.toUpperCase()));
  const valid = suggestStIdentifier(base);
  if (!used.has(valid.toUpperCase())) return valid;
  const stem = valid.replace(/_+$/, '');
  for (let suffix = 2; ; suffix++) {
    const candidate = `${stem}_${suffix}`;
    if (!used.has(candidate.toUpperCase())) return candidate;
  }
}

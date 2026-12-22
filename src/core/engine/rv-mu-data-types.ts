// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Pure MU data rules shared by the inspector and the lazy runtime. No registration or store. */
export type MUDataType = 'Text' | 'Int' | 'Float' | 'Bool';
export type MUDataValue = string | number | boolean;

export interface MUDataField {
  Name: string;
  Type: MUDataType;
  /** Null or absent starts unset; explicit 0, empty text and false retain their meaning. */
  Default?: MUDataValue | null;
  ShowOnLabel: boolean;
}

export interface MUDataConfig { Fields: MUDataField[] }

export const MU_DATA_TYPE_MISMATCH = 'mu-data-type-mismatch';
export const MU_DATA_UNKNOWN_FIELD = 'mu-data-unknown-field';
export const MU_DATA_FIELD_TYPE_CONFLICT = 'mu-data-field-type-conflict';
export const MU_DATA_INVALID_FIELDS = 'mu-data-invalid-fields';
export const MU_DATA_MAX_FIELDS = 32;
export const MU_DATA_MAX_TEXT_LENGTH = 256;

// `$` alone also accepts a final newline in JavaScript; require the true end.
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$(?![\s\S])/;

export function isMUDataFieldName(value: unknown): value is string {
  return typeof value === 'string' && FIELD_NAME.test(value);
}

export function isMUDataType(value: unknown): value is MUDataType {
  return value === 'Text' || value === 'Int' || value === 'Float' || value === 'Bool';
}

/** Read and write validation share these exact rules; no coercion or rounding. */
export function isMUDataValue(type: MUDataType, value: unknown): value is MUDataValue {
  switch (type) {
    case 'Text': return typeof value === 'string' && value.length <= MU_DATA_MAX_TEXT_LENGTH;
    case 'Int': return typeof value === 'number' && Number.isInteger(value);
    case 'Float': return typeof value === 'number' && Number.isFinite(value);
    case 'Bool': return typeof value === 'boolean';
    default: return false;
  }
}

export function defaultMUDataValue(type: MUDataType): MUDataValue {
  switch (type) {
    case 'Text': return '';
    case 'Bool': return false;
    case 'Int': case 'Float': return 0;
  }
}

/** Editor helper. Different types preserve a value only for lossless Int -> Float. */
export function convertMUDataValue(value: unknown, from: MUDataType, to: MUDataType): MUDataValue | null {
  if (value == null) return null;
  if ((from === to || (from === 'Int' && to === 'Float')) && isMUDataValue(from, value)) return value;
  return defaultMUDataValue(to);
}

export interface MUDataValidationIssue {
  code: typeof MU_DATA_TYPE_MISMATCH | typeof MU_DATA_INVALID_FIELDS;
  detail: string;
}

/** Pure, cold-path validation for loading, spawning and the future struct editor. */
export function validateMUDataFields(fields: unknown): MUDataValidationIssue | null {
  if (!Array.isArray(fields) || fields.length > MU_DATA_MAX_FIELDS) {
    return { code: MU_DATA_INVALID_FIELDS, detail: 'Fields must be a list of at most 32 fields.' };
  }
  const names = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] as Partial<MUDataField> | null;
    if (!f || !isMUDataFieldName(f.Name) || names.has(f.Name)) {
      return { code: MU_DATA_INVALID_FIELDS, detail: `Fields[${i}].Name must be a unique identifier matching [A-Za-z_][A-Za-z0-9_]*.` };
    }
    if (!isMUDataType(f.Type) || (f.Default != null && !isMUDataValue(f.Type, f.Default))) {
      return { code: MU_DATA_TYPE_MISMATCH, detail: `Field "${f.Name}" needs a valid Type and a Default matching that type.` };
    }
    if (typeof f.ShowOnLabel !== 'boolean') {
      return { code: MU_DATA_INVALID_FIELDS, detail: `Field "${f.Name}" needs a boolean ShowOnLabel.` };
    }
    names.add(f.Name);
  }
  return null;
}

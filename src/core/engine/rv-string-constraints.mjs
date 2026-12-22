// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** @typedef {{pattern?: string, patternHint?: string, minLength?: number, maxLength?: number}} StringConstraintFields */
/** @type {Map<string, RegExp>} */
const patterns = new Map();

/** Read metadata only from plain (possibly nullable) string properties. */
export function readStringConstraints(property) {
  const type = property.type;
  if (!(type === 'string' || (Array.isArray(type) && type.length === 2
    && type.includes('string') && type.includes('null')))
    || property.enum || property.enumMap || property.typeFrom) return {};
  const out = {};
  for (const key of ['pattern', 'patternHint']) {
    if (typeof property[key] === 'string') out[key] = property[key];
  }
  for (const key of ['minLength', 'maxLength']) {
    if (Number.isInteger(property[key]) && property[key] >= 0) out[key] = property[key];
  }
  return out;
}

/** Type/null checks belong to the caller; this leaf checks string constraints only. */
export function stringConstraintRejection(constraints, value) {
  const length = [...value].length;
  if (constraints.minLength !== undefined && length < constraints.minLength) {
    return constraints.minLength === 1 ? 'Must not be empty' : `Minimum length is ${constraints.minLength}`;
  }
  if (constraints.maxLength !== undefined && length > constraints.maxLength) {
    return `Maximum length is ${constraints.maxLength}`;
  }
  if (constraints.pattern !== undefined) {
    let regex = patterns.get(constraints.pattern);
    if (!regex) {
      regex = new RegExp(constraints.pattern, 'u');
      patterns.set(constraints.pattern, regex);
    }
    if (!regex.test(value)) return constraints.patternHint ?? `Must match ${constraints.pattern}`;
  }
  return null;
}

/** Primary names win over aliases, including ambiguous legacy spellings. */
export function canonicalFieldName(def, field) {
  if (Object.hasOwn(def?.properties ?? {}, field)) return field;
  for (const [primary, aliases] of Object.entries(def?.aliases ?? {})) {
    if (aliases.includes(field)) return primary;
  }
  return field;
}

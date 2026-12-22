// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readStringConstraints } from './rv-string-constraints.mjs';

/** Resolve the same scalar references as the runtime mapper; local keywords win. */
function resolvedProperty(doc, property) {
  const ref = property.$ref?.startsWith('#/$defs/') ? doc.$defs?.[property.$ref.slice(8)] : undefined;
  return ref && ['string', 'number', 'integer', 'boolean'].includes(String(ref.type))
    ? { ...ref, ...property } : property;
}

/**
 * Build once per schema snapshot. Index groups identify components, excluding helper defs.
 * Entries retain alias order for readers (primary stored value takes precedence).
 * Only constrained fields are retained; lists contain one level of scalar item fields.
 */
export function buildStringConstraintIndex(doc) {
  const index = new Map();
  const types = new Set(['components', 'structure', 'signals', 'logicSteps', 'recording', 'connections']
    .flatMap(group => Object.keys(doc[group] ?? {})));
  const fieldsOf = def => Object.entries(def?.properties ?? {}).flatMap(([name, raw]) => {
    const p = resolvedProperty(doc, raw);
    const constraints = readStringConstraints(p);
    return ['pattern', 'minLength', 'maxLength'].some(key => constraints[key] !== undefined)
      ? [{ name, aliases: def.aliases?.[name] ?? [], nullable: Array.isArray(p.type) && p.type.includes('null'), ...constraints }] : [];
  });
  for (const type of types) {
    const def = doc.$defs?.[type];
    const fields = fieldsOf(def);
    const lists = Object.entries(def?.properties ?? {}).flatMap(([name, p]) => {
      if (p.type !== 'array' || p.items?.type !== 'object' || !p.items.properties) return [];
      const itemFields = fieldsOf(p.items);
      return itemFields.length ? [{ name, aliases: def.aliases?.[name] ?? [], itemFields }] : [];
    });
    if (fields.length || lists.length) index.set(type, { fields, lists });
  }
  return index;
}

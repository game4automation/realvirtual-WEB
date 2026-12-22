// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ComponentSchema } from './rv-component-registry';

/** Registered component schemas for auto-derivation of CONSUMED fields */
export const registeredSchemas = new Map<string, ComponentSchema>();

/**
 * The reference fields of a registered type that can carry a PLC OUTPUT, i.e. an input of the component:
 * the `componentRef + signal` slots declared in the schema plus references declared through `refSignalTypes` (e.g. the
 * optional `SignalEnable` of Drive_ErraticPosition). Same schema introspection, no parallel table.
 */
export function getPlcInputRefFields(componentType: string): readonly string[] {
  const schema = registeredSchemas.get(componentType);
  if (!schema) return EMPTY_PLC_INPUT_FIELDS;
  const fields: string[] = [];
  for (const [field, desc] of Object.entries(schema)) {
    if (desc.type !== 'componentRef') continue;
    if (desc.signal?.startsWith('PLCOutput') || desc.refSignalTypes?.some(type => type.startsWith('PLCOutput'))) fields.push(field);
  }
  return fields;
}
const EMPTY_PLC_INPUT_FIELDS: readonly string[] = Object.freeze([]);

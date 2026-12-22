// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Schema-declared reference leaves, including stored {address} records without type.
 * Unknown object fields are never interpreted as node references. Loaded with the inventory. */
import { getRawOdtDef } from './rv-component-registry';

interface Schema { $ref?: string; refType?: string; properties?: Record<string, Schema>; items?: Schema }
export function visitStoredSchemaReferences(component: string, value: unknown,
  visit: (value: unknown, trail: Array<string | number>) => void): void {
  const walk = (data: unknown, schema: Schema, trail: Array<string | number>, resolving = new Set<string>()): void => {
    if (data === null || data === undefined) return;
    if (schema.$ref === '#/$defs/ComponentReference' || schema.refType) {
      if (schema.items && Array.isArray(data)) data.forEach((item, i) => visit(item, [...trail, i]));
      else visit(data, trail);
      return;
    }
    if (schema.$ref?.startsWith('#/$defs/')) {
      const name = schema.$ref.slice(8); if (resolving.has(name)) return;
      const definition = getRawOdtDef(name); if (definition) walk(data, definition as Schema, trail, new Set([...resolving, name]));
      return;
    }
    if (Array.isArray(data)) { if (schema.items) data.forEach((item, i) => walk(item, schema.items!, [...trail, i])); return; }
    if (typeof data !== 'object') return;
    for (const [field, definition] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(data, field)) walk((data as Record<string, unknown>)[field], definition, [...trail, field]);
    }
  };
  const schema = getRawOdtDef(component.replace(/_\d+$/, ''));
  if (schema) walk(value, schema as Schema, []);
}

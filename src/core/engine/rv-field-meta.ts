// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  getFieldDescriptor,
  getRawOdtDef,
  getRegisteredSchema,
  loadSchemaFromSpec,
  type FieldDescriptor,
} from './rv-component-registry';

/** Effective field metadata follows the winning descriptor. */
export type FieldMeta = FieldDescriptor;

type EffectiveDataResolver = (candidate: Record<string, unknown>, at: unknown) => Record<string, unknown>;
const effectiveResolvers = new Map<string, EffectiveDataResolver>();

export function registerEffectiveData(type: string, resolve: EffectiveDataResolver): void {
  effectiveResolvers.set(type.replace(/_\d+$/, ''), resolve);
}

/** The caller supplies the candidate, including explicit nulls replacing stored own values. */
export function effectiveDataOf(type: string, candidate: Record<string, unknown>, at: unknown): Record<string, unknown> {
  return effectiveResolvers.get(type.replace(/_\d+$/, ''))?.(candidate, at) ?? {};
}

/**
 * Resolve instance, runtime or unregistered ODT metadata without registering a type.
 * For a type with a registered runtime schema, missing descriptor data is not
 * filled from raw ODT. ODT metadata is only a fallback for unregistered types.
 */
export function fieldMetaOf(
  type: string,
  field: string,
  data?: Readonly<Record<string, unknown>>,
): FieldMeta | undefined {
  type = type.replace(/_\d+$/, '');
  const runtime = getRegisteredSchema(type);
  const raw = getRawOdtDef(type);
  const schema = runtime ?? (raw ? loadSchemaFromSpec(type) : undefined);
  if (schema && !Object.prototype.hasOwnProperty.call(schema, field)) {
    field = Object.entries(schema).find(([, desc]) => desc.aliases?.includes(field))?.[0] ?? field;
  }
  const desc = getFieldDescriptor(type, field, data) ?? (!runtime ? schema?.[field] : undefined);
  return desc;
}

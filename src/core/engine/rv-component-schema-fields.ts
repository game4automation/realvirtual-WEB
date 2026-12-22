// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Lazy field-constraint output for component schema detail queries. */
import {
  getRawOdtDef,
  getRegisteredSchema,
  loadSchemaFromSpec,
  type FieldDescriptor,
} from './rv-component-registry';
import { uiMetaOf } from './rv-ui-meta';
import { fieldRendererRegistry } from '../hmi/rv-field-renderer-registry';
import type { ComponentFieldInfo } from './rv-component-schema-info';

const CONSTRAINT_KEYS = [
  'min',
  'max',
  'exclusiveMin',
  'step',
  'options',
  'refTarget',
  'refSignalTypes',
  'scaleField',
  'enumMap',
  'refType',
] as const;

/** Detail-query fields include declared constraints and true-only scalar flags. */
export type ComponentFieldInfoExt = ComponentFieldInfo & { advanced?: true } & Pick<
  FieldDescriptor,
  typeof CONSTRAINT_KEYS[number] | 'nullable' | 'integer'
>;

/**
 * Enrich fields from describeComponentType without changing the eager reader.
 * ODT types use the spec mapper; inline types use their registered schema.
 * Undefined constraints and false nullable/integer flags stay absent.
 */
/** SignalConnector supplies its code filter directly to ComponentSection, outside the registry. */
export function hasCodeVisibility(type: string, field?: string): boolean {
  return type === 'SignalConnector' || fieldRendererRegistry.hasVisibility(type, field);
}

export function withFieldConstraints(type: string, fields: ComponentFieldInfo[]): ComponentFieldInfoExt[] {
  let schema: ReturnType<typeof getRegisteredSchema>;
  if (getRawOdtDef(type) !== undefined) {
    try {
      schema = loadSchemaFromSpec(type);
    } catch {
      // Shared definitions such as ComponentReference contain properties the mapper cannot map.
      schema = undefined;
    }
  } else {
    schema = getRegisteredSchema(type);
  }
  return fields.map((field) => {
    const descriptor = schema?.[field.name];
    const meta = uiMetaOf(type, field.name);
    const group = (getRegisteredSchema(type)?.[field.name] ?? descriptor)?.group ?? meta?.group;
    const advanced = (getRegisteredSchema(type)?.[field.name] ?? descriptor)?.advanced ?? meta?.advanced;
    const constraints: Partial<Pick<FieldDescriptor, typeof CONSTRAINT_KEYS[number]>> = {};
    if (descriptor) {
      for (const key of CONSTRAINT_KEYS) {
        const value = descriptor[key];
        if (key === 'refType' && field.refType !== undefined) continue;
        if (value !== undefined) Object.assign(constraints, { [key]: value });
      }
    }
    return {
      ...field,
      ...constraints,
      ...(group !== undefined ? { group } : {}),
      ...(advanced === true ? { advanced } : {}),
      ...(meta?.visibleWhen !== undefined ? { visibleWhen: meta.visibleWhen } : {}),
      ...(meta?.unsetValue !== undefined ? { unsetValue: meta.unsetValue } : {}),
      ...(hasCodeVisibility(type, field.name) ? { visibility: 'code' as const } : {}),
      ...(descriptor?.nullable === true ? { nullable: true } : {}),
      ...(descriptor?.integer === true ? { integer: true } : {}),
    };
  });
}

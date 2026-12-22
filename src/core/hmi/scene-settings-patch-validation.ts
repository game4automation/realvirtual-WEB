// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getRawOdtDef, type OdtProperty } from '../engine/rv-component-registry';
import { isReleased } from '../rv-release-gate';
import { isPresentationField, isSceneSettingsPatchField } from '../engine/rv-scene-settings-fields';
import { unrepresentableReason } from './scene/rv-scene-settings-into-model';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Validate supplied values against the canonical definition, without defaulting or coercion. */
function valueRefusal(value: unknown, rule: OdtProperty): string | null {
  if (rule.$ref === '#/$defs/ComponentReference') {
    return value === null || object(value) && value.type === 'ComponentReference'
      && typeof value.address === 'string' && /^(?:[^/#]+\/)*[^/#]*#[^/#]+$/.test(value.address)
      && typeof value.componentType === 'string' && !('path' in value)
      && (value.componentIndex === undefined || Number.isInteger(value.componentIndex) && Number(value.componentIndex) >= 0)
      ? null : 'Expected a ComponentReference with a NodeId address, or null';
  }
  if (rule.$ref === '#/$defs/Vector3') {
    return object(value) && ['x', 'y', 'z'].every(axis => typeof value[axis] === 'number' && Number.isFinite(value[axis]))
      ? null : 'Expected finite x, y, z coordinates';
  }
  if (rule.enum && !rule.enum.includes(value as string)) return 'Expected a schema enum value';
  if (rule.type === 'array') {
    if (!Array.isArray(value)) return 'Expected an array';
    if (rule.maxItems !== undefined && value.length > rule.maxItems) return `Maximum ${rule.maxItems} entries`;
    for (let index = 0; index < value.length; index++) {
      const reason = valueRefusal(value[index], rule.items as OdtProperty);
      if (reason) return `[${index}]: ${reason}`;
    }
  } else if (rule.type === 'object') {
    if (!object(value)) return 'Expected a struct object';
    const properties = (rule as OdtProperty & { properties?: Record<string, OdtProperty> }).properties ?? {};
    for (const [field, property] of Object.entries(properties)) {
      if (!Object.hasOwn(value, field)) continue;
      const reason = valueRefusal(value[field], property);
      if (reason) return `${field}: ${reason}`;
    }
  } else if (typeof value !== rule.type) return `Expected ${String(rule.type)}`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'Expected a finite number';
    if (rule.minimum !== undefined && value < rule.minimum || rule.maximum !== undefined && value > rule.maximum
      || rule.exclusiveMinimum !== undefined && value <= rule.exclusiveMinimum
      || rule.anyOf && !rule.anyOf.some(range => range.const !== undefined ? value === range.const
        : (range.minimum === undefined || value >= range.minimum) && (range.maximum === undefined || value <= range.maximum))) {
      return 'Number is outside the allowed schema range';
    }
  }
  return null;
}

export function sceneSettingsPatchRefusal(fields: unknown): string | null {
  if (!object(fields)) return 'fields must be an object';
  const properties = getRawOdtDef('SceneSettings')!.properties!;
  for (const [field, value] of Object.entries(fields)) {
    if (!isSceneSettingsPatchField(field)) return `Unknown start/sharing field "${field}"`;
    if (isPresentationField(field) && !isReleased('hmi.gameView')) return `${field} requires hmi.gameView`;
    const reason = unrepresentableReason(value) ?? valueRefusal(value, properties[field]);
    if (reason) return `${field}: ${reason}`;
  }
  return null;
}

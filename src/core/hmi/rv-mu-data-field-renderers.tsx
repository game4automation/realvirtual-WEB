// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Inspector presentation of the MU-data stations (plan-2396): the `Field` path choice with the
 * declarations in the scene's MUData, visibility by `Source`, a `Constant` editor that follows
 * the type of the target field, and the "Sensor on this node" placeholder of the Sensor picker.
 * Everything composes the standard editors (inspector-editors 1, 3, 10); nothing writes directly
 * (inspector-editors 5: the row's commit callback). Registered by the mu-data feature body.
 */

import { lazy, Suspense, useEffect, useState } from 'react';
import { Tooltip } from '@mui/material';
import { descriptionsLoaded, ensureDescriptions, getFieldDescription, subscribeDescriptions } from '../engine/rv-component-schema-info';
import { getFieldDescriptor, getRawOdtDef, getRegisteredSchema } from '../engine/rv-component-registry';
import { fieldRendererRegistry, type FieldRendererProps, type FieldVisibility } from './rv-field-renderer-registry';
import { LazyReferencePickerRow as ReferencePickerRow } from './LazyReferencePickerRow';
import { referenceTargetOf } from './rv-reference-field';
import { declarationsFor, subscribeDeclarations } from './rv-mu-data-declarations';
import { stationTargetResolution } from './rv-mu-data-station-target';
import { ConstantEditor, FieldNameEditor } from './rv-mu-data-station-editors';

/** Station components that carry the shared Sensor / Field presentation. */
export const MU_DATA_STATION_TYPES = ['MUDataWriter', 'BarcodeReader'] as const;

/** Placeholder of the Sensor picker while the reference is empty. */
export const SENSOR_PLACEHOLDER = 'Sensor on this node';

export { declaredMUDataFields } from './rv-mu-data-station-target';

/** Visibility rules by `Source` (presentation only; hidden values stay in the file). */
export const muDataStationFieldVisible: FieldVisibility = (field, data, at) => {
  const source = data.Source ?? 'Constant';
  if (/^(Value|Data)(Text|Int|Float|Bool)$/.test(field)) {
    // Preserve unresolved authored assignments too. ComponentSection keeps resolved
    // assignments visible from the shared SlotRow.mapping/targetName, including
    // SignalLinks and placement mappings which do not populate this raw field.
    const stored = data[field];
    if (stored !== undefined && stored !== null && stored !== '') return true;
    if (field.startsWith('Value') && source !== 'Signal') return false;
    const resolution = at?.viewer ? stationTargetResolution(declarationsFor(at.viewer).read(), data.Field) : undefined;
    const target = resolution?.kind;
    if (!target) return true;
    if (field.startsWith('Data') && (target === 'Int' || (target === 'Float' && resolution?.source === 'value'))) {
      return field === 'DataInt' || field === 'DataFloat';
    }
    // A number that is only known from its value can be written from either numeric signal:
    // ValueInt alone writes a whole number, ValueFloat wins when both are bound (plan-2486).
    if (field.startsWith('Value') && target === 'Float' && resolution?.source === 'value') {
      return field === 'ValueInt' || field === 'ValueFloat';
    }
    return field.endsWith(target === 'Json' ? 'Text' : target);
  }
  switch (field) {
    case 'TextAs': return source === 'Constant' || source === 'Signal';
    case 'Constant': return source === undefined || source === 'Constant';
    case 'Pattern': return source === 'Pattern';
    case 'CounterStart': return source === 'Counter' || source === 'Pattern';
    case 'ValueText': case 'ValueInt': case 'ValueFloat': case 'ValueBool': return source === 'Signal';
    default: return true;
  }
};

/** The standard Sensor picker, with the meaning of an empty reference as its placeholder. */
function SensorPicker({ value, fieldName, componentType, nodePath, viewer, onEdit }: FieldRendererProps) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (descriptionsLoaded()) return;
    const off = subscribeDescriptions(() => refresh(n => n + 1));
    ensureDescriptions().catch(() => undefined);
    return off;
  }, [componentType]);
  const description = getFieldDescription(componentType, fieldName);
  const type = getRawOdtDef(componentType) || getRegisteredSchema(componentType)
    ? componentType : componentType.replace(/_\d+$/, '');
  const target = referenceTargetOf(type, fieldName);
  return target ? <ReferencePickerRow label={description
    ? <Tooltip title={description} describeChild><span tabIndex={0}>{fieldName}</span></Tooltip> : undefined} fieldName={fieldName} componentType={componentType} value={value} target={target}
    nodePath={nodePath} viewer={viewer} disabled={!onEdit} onEdit={(next) => onEdit?.(next)} emptyLabel={SENSOR_PLACEHOLDER} /> : null;
}

muDataStationFieldVisible.subscribe = subscribeDeclarations;

let registered = false;
const LazyMUDataJsonField = lazy(() => import('./rv-mu-data-json-fields'));
function MUDataJsonField(props: FieldRendererProps) {
  return <Suspense fallback={<span role="status">Loading editor…</span>}><LazyMUDataJsonField {...props} /></Suspense>;
}

/** Idempotent; called from the mu-data feature body. */
export function registerMUDataFieldRenderers(): void {
  if (registered) return;
  registered = true;
  for (const fieldName of ['Data', 'LabelPaths']) {
    fieldRendererRegistry.register({ componentType: 'MUData', fieldName, component: MUDataJsonField, layout: 'value' });
  }
  // Older templates store only Fields; offer the new editors without authoring defaults.
  fieldRendererRegistry.registerDefaults('MUData', () => Object.fromEntries(
    ['Data', 'LabelPaths'].map(field => [field, getFieldDescriptor('MUData', field)?.default]),
  ));
  fieldRendererRegistry.registerVisibility('MUData', (field, data) => field !== 'Schema' && (field !== 'Fields' || !Array.isArray(data.Fields) || data.Fields.length > 0));
  for (const type of MU_DATA_STATION_TYPES) {
    fieldRendererRegistry.registerVisibility(type, muDataStationFieldVisible);
    fieldRendererRegistry.registerDefaults(type, () => Object.fromEntries(
      (type === 'MUDataWriter' ? ['Field', 'Source', 'TextAs', 'Constant', 'Pattern', 'CounterStart'] : ['Field'])
        .map(field => [field, getFieldDescriptor(type, field)?.default]),
    ));

    fieldRendererRegistry.register({ componentType: type, fieldName: 'Sensor', component: SensorPicker });
    fieldRendererRegistry.register({ componentType: type, fieldName: 'Field', component: FieldNameEditor, layout: 'value' });
  }
  for (const fieldName of ['CountPath', 'ItemsPath', 'KeyPath']) {
    fieldRendererRegistry.register({ componentType: 'LoadStack', fieldName, component: FieldNameEditor, layout: 'value' });
  }
  fieldRendererRegistry.register({ componentType: 'MUDataWriter', fieldName: 'Constant', component: ConstantEditor, layout: 'value' });
}

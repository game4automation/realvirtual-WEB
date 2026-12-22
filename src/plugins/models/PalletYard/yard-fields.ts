// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FieldDescriptor } from '@rv/core/engine/rv-component-registry';
import { DEFAULT_SIZE, DEFAULT_VEHICLES, DEFAULT_YARD, NO_AGV_DOWNTIME, SIZE_MAX, SIZE_MIN, maxVehiclesFor, type YardComposition } from './yard-compose';

export const VEHICLE_COUNT_FIELD = 'VehicleCount';
export const VEHICLE_COUNT_MAX = maxVehiclesFor(SIZE_MAX);
export const AGV_MTBF_FIELD = 'AgvMtbf';
export const AGV_MTTR_FIELD = 'AgvMttr';
export const AGV_DOWNTIME_STOCHASTIC_FIELD = 'AgvDowntimeStochastic';

export interface YardField {
  effect: 'live' | 'reset' | 'rebuild';
  schema: FieldDescriptor;
  family?: 'pick' | 'station';
  heading?: string;
}

// The schema and effect of every editable root field live here.
export const YARD_FIELDS: Readonly<Record<string, YardField>> = {
  StationRatePerHour: { effect: 'live', family: 'pick', heading: 'Production load', schema: {
    type: 'number', unit: 'Pal/h', min: 0, max: 120, step: 1,
    default: Math.round(3600 / DEFAULT_YARD.config.production.intervalSec),
  } },
  StationActive: { effect: 'reset', family: 'station', heading: 'Stations', schema: {
    type: 'boolean', default: true,
  } },
  Size: { effect: 'rebuild', schema: {
    type: 'number', integer: true, unit: 'modules', min: SIZE_MIN, max: SIZE_MAX, step: 1, default: DEFAULT_SIZE, label: 'Module',
  } },
  SlotsPerModule: { effect: 'reset', schema: {
    type: 'number', integer: true, min: 0, max: 3, step: 1, default: 3, label: 'Buffer slots per module',
  } },
  ShippingEverySec: { effect: 'live', schema: {
    type: 'number', unit: 's', min: Number.MIN_VALUE, default: 1200, label: 'Pause every',
  } },
  ShippingDurationSec: { effect: 'live', schema: {
    type: 'number', unit: 's', min: 0, default: 300, label: 'Duration',
  } },
  BatteryThreshold: { effect: 'live', schema: {
    type: 'number', unit: '%', min: 5, max: 95, step: 1, default: 30, label: 'Charge threshold',
  } },
  BatteryTarget: { effect: 'live', schema: {
    type: 'number', unit: '%', min: 5, max: 95, step: 1, default: 80, label: 'Charge target',
  } },
  [VEHICLE_COUNT_FIELD]: { effect: 'rebuild', schema: {
    type: 'number', integer: true, default: DEFAULT_VEHICLES, min: 1, max: VEHICLE_COUNT_MAX, step: 1, label: 'AGVs',
  } },
  [AGV_MTBF_FIELD]: { effect: 'rebuild', schema: {
    type: 'number', default: NO_AGV_DOWNTIME.mtbf, min: 0, step: 60, unit: 's', label: 'AGV MTBF',
  } },
  [AGV_MTTR_FIELD]: { effect: 'rebuild', schema: {
    type: 'number', default: NO_AGV_DOWNTIME.mttr, min: 1, step: 60, unit: 's', label: 'AGV MTTR',
  } },
  [AGV_DOWNTIME_STOCHASTIC_FIELD]: { effect: 'rebuild', schema: {
    type: 'boolean', default: NO_AGV_DOWNTIME.stochastic, label: 'AGV downtime stochastic',
  } },
};

// Family rows use the composition's stations, rather than an independent id list.
export function yardFieldEntries(yard: Pick<YardComposition, 'stations'>): [string, YardField][] {
  return Object.entries(YARD_FIELDS).flatMap(([name, def]): [string, YardField][] => {
    if (!def.family) return [[name, def]];
    return yard.stations.filter(s => s.kind === 'pick' || (def.family === 'station' && s.kind === 'drop'))
      .sort((a, b) => a.id[0].localeCompare(b.id[0]) || Number(a.id.slice(1)) - Number(b.id.slice(1)))
      .map(s => [`${name}.${s.id}`, { ...def, schema: { ...def.schema, label: s.id } }]);
  });
}

export function yardFieldOf(field: string, yard: Pick<YardComposition, 'stations'>): YardField | undefined {
  return yardFieldEntries(yard).find(([name]) => name === field)?.[1];
}

/** Read only the stations that exist; dormant flat keys are never changed. */
export function readYardStationFields(yard: Pick<YardComposition, 'stations'>, cfg: Readonly<Record<string, unknown>> = {}): Record<string, number | boolean> {
  return Object.fromEntries(yardFieldEntries(yard).filter(([, def]) => def.family).map(([field, def]) => {
    const raw = cfg[field];
    const d = def.schema;
    const usable = d.type === 'boolean' ? typeof raw === 'boolean'
      : typeof raw === 'number' && Number.isFinite(raw) && raw >= d.min! && raw <= d.max!;
    return [field, usable ? raw as number | boolean : d.default as number | boolean];
  }));
}

export const YARD_STRUCTURAL_FIELDS: readonly string[] = Object.keys(YARD_FIELDS).filter(f => YARD_FIELDS[f].effect === 'rebuild');

export interface YardRootFields {
  Size: number;
  SlotsPerModule: number;
  ShippingEverySec: number;
  ShippingDurationSec: number;
  BatteryThreshold: number;
  BatteryTarget: number;
}

/** Read document data without coercion or writes; unusable fields use schema defaults. */
export function readYardFields(cfg: Readonly<Record<string, unknown>> = {}): YardRootFields {
  const number = (field: string): number => {
    const { schema } = YARD_FIELDS[field];
    const raw = cfg[field];
    return typeof raw === 'number' && Number.isFinite(raw) && (!schema.integer || Number.isInteger(raw))
      && (schema.min === undefined || raw >= schema.min) && (schema.max === undefined || raw <= schema.max)
      ? raw : schema.default as number;
  };
  const fields: YardRootFields = {
    Size: number('Size'), SlotsPerModule: number('SlotsPerModule'),
    ShippingEverySec: number('ShippingEverySec'), ShippingDurationSec: number('ShippingDurationSec'),
    BatteryThreshold: number('BatteryThreshold'), BatteryTarget: number('BatteryTarget'),
  };
  // Invalid pairs fall back together so the resulting configuration is usable.
  if (fields.ShippingEverySec <= 0 || fields.ShippingDurationSec >= fields.ShippingEverySec) {
    fields.ShippingEverySec = YARD_FIELDS.ShippingEverySec.schema.default as number;
    fields.ShippingDurationSec = YARD_FIELDS.ShippingDurationSec.schema.default as number;
  }
  if (fields.BatteryThreshold >= fields.BatteryTarget) {
    fields.BatteryThreshold = YARD_FIELDS.BatteryThreshold.schema.default as number;
    fields.BatteryTarget = YARD_FIELDS.BatteryTarget.schema.default as number;
  }
  return fields;
}

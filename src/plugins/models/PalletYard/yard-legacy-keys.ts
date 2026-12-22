// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface LegacyYardField {
  readonly key: string;
  readonly address: '#palletyard-root';
  readonly component: 'PalletYard';
  readonly field: string;
}

// Family placeholders match station ids independently of the current composition.
export const PALLET_YARD_LEGACY_KEYS: readonly LegacyYardField[] = [
  ['size', 'Size'],
  ['vehicles', 'VehicleCount'],
  ['buffer.slotsPerModule', 'SlotsPerModule'],
  ['shipping.everySec', 'ShippingEverySec'],
  ['shipping.durationSec', 'ShippingDurationSec'],
  ['battery.threshold', 'BatteryThreshold'],
  ['battery.target', 'BatteryTarget'],
  ['production.{A-id}.ratePerHour', 'StationRatePerHour.{A-id}'],
  ['station.{A/V-id}.active', 'StationActive.{A/V-id}'],
].map(([key, field]): LegacyYardField => Object.freeze({ key: `palletYard.${key}`, address: '#palletyard-root', component: 'PalletYard', field }));

export function legacyPalletYardField(key: string): Omit<LegacyYardField, 'key'> | undefined {
  for (const row of PALLET_YARD_LEGACY_KEYS) {
    const placeholder = /\{[^}]+\}/.exec(row.key)?.[0];
    if (!placeholder) {
      if (row.key === key) return { address: row.address, component: row.component, field: row.field };
      continue;
    }
    const [before, after] = row.key.split(placeholder);
    if (!key.startsWith(before) || !key.endsWith(after)) continue;
    const id = key.slice(before.length, key.length - after.length);
    if (!(placeholder === '{A-id}' ? /^A[1-9]\d*$/ : /^[AV][1-9]\d*$/).test(id)) continue;
    return { address: row.address, component: row.component, field: row.field.replace(placeholder, id) };
  }
  return undefined;
}

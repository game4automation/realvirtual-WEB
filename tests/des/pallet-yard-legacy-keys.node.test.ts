// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { PALLET_YARD_LEGACY_KEYS, legacyPalletYardField } from '../../src/plugins/models/PalletYard/yard-legacy-keys';

describe('legacy PalletYard planning addresses', () => {
  it('maps every former scalar key to its root component field', () => {
    const scalar = {
      size: 'Size', vehicles: 'VehicleCount', 'buffer.slotsPerModule': 'SlotsPerModule',
      'shipping.everySec': 'ShippingEverySec', 'shipping.durationSec': 'ShippingDurationSec',
      'battery.threshold': 'BatteryThreshold', 'battery.target': 'BatteryTarget',
    };
    expect(PALLET_YARD_LEGACY_KEYS).toHaveLength(9);
    for (const [key, field] of Object.entries(scalar)) {
      expect(legacyPalletYardField(`palletYard.${key}`)).toEqual({ address: '#palletyard-root', component: 'PalletYard', field });
    }
  });
  it('maps both station families, including stations outside the current composition', () => {
    for (const id of [...Array.from({ length: 16 }, (_, i) => `A${i + 1}`), 'A999']) {
      expect(legacyPalletYardField(`palletYard.production.${id}.ratePerHour`)).toEqual({
        address: '#palletyard-root', component: 'PalletYard', field: `StationRatePerHour.${id}`,
      });
    }
    for (const id of [...Array.from({ length: 16 }, (_, i) => [`A${i + 1}`, `V${i + 1}`]).flat(), 'A999', 'V999']) {
      expect(legacyPalletYardField(`palletYard.station.${id}.active`)?.field).toBe(`StationActive.${id}`);
    }
  });
  it('refuses unknown owners, keys and malformed family ids; AGV downtime had no planning keys', () => {
    for (const key of ['other.size', 'palletYard.unknown', 'palletYard.AgvMtbf',
      'palletYard.production.V1.ratePerHour', 'palletYard.production.A0.ratePerHour',
      'palletYard.station.A01.active', 'palletYard.station.P1.active']) {
      expect(legacyPalletYardField(key), key).toBeUndefined();
    }
  });
});

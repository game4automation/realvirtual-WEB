// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// PalletYard component fields, runtime configuration and live takt changes.
import { describe, expect, it } from 'vitest';
import { derivePalletYardConfig, intervalOfRate } from '../../src/plugins/models/PalletYard/parameters';
import { validateYardComponent, registerPalletYardSchema } from '../../src/plugins/models/PalletYard/yard-schema';
import { YARD_FIELDS, yardFieldEntries } from '../../src/plugins/models/PalletYard/yard-fields';
import { checkFieldValue } from '../../src/core/params/rv-param-field';
import { viewerParamFieldEnv } from '../../src/core/params/rv-param-apply';
import { DEFAULT_YARD, composeYard } from '../../src/plugins/models/PalletYard/yard-compose';
import { PALLET_YARD_CONFIG } from '../../src/plugins/models/PalletYard/layout';
import { createTakt, intervalOf, retimeTakt, taktDue, taktHeadFree } from '@rv/core/fleet/core/order-sources';

registerPalletYardSchema();
describe('PalletYard component field declaration', () => {
  it('declares size with its bounds, default and rebuild effect', () => {
    expect(YARD_FIELDS.Size).toMatchObject({ effect: 'rebuild',
      schema: { integer: true, min: 1, max: 16, step: 1, default: 2, unit: 'modules', label: 'Module' } });
  });
  it('expands family fields for every size and keeps structural values out of live updates', () => {
    for (const size of [1, 2, 4, 16]) {
      const fields = yardFieldEntries(composeYard(size));
      expect(fields.map(([name]) => name)).toContain(`StationRatePerHour.A${size}`);
      expect(fields.map(([name]) => name)).toContain(`StationActive.V${size}`);
      expect(fields.map(([name]) => name)).not.toContain(`StationRatePerHour.A${size + 1}`);
      for (const [name, def] of fields) {
        const structural = name === 'Size' || name === 'VehicleCount' || name.startsWith('Agv');
        expect(def.effect, name).toBe(structural ? 'rebuild'
          : name.startsWith('StationActive.') || name === 'SlotsPerModule' ? 'reset' : 'live');
      }
    }
  });
  it('admits size only as a whole number in range', () => {
    for (const value of [17, 0, 2.5]) expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', 'Size', value).ok).toBe(false);
    expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', 'Size', 4).ok).toBe(true);
  });
});

describe('derivePalletYardConfig', () => {
  it('at the defaults equals the composition (and the legacy configuration) — the M3 parity base', () => {
    const cfg = derivePalletYardConfig(DEFAULT_YARD, {});
    const { intervalPerOutput, ...production } = cfg.production;
    expect({ ...cfg, production }).toEqual(DEFAULT_YARD.config);
    expect(intervalPerOutput).toEqual([90, 90]);
    expect({ ...cfg, production }).toEqual(PALLET_YARD_CONFIG);
    // a copy — the composition stays untouched by a later live change
    cfg.battery.threshold = 1;
    expect(DEFAULT_YARD.config.battery.threshold).toBe(30);
  });

  it('drops a switched-off station and keeps phase / pause offset with the remaining one', () => {
    const cfg = derivePalletYardConfig(DEFAULT_YARD, { 'StationActive.A1': false, 'StationActive.V1': false });
    expect(cfg.stations.filter((s) => s.kind === 'pick').map((s) => s.id)).toEqual(['A2']);
    expect(cfg.production.phaseSec).toEqual([45]);
    expect(cfg.stations.filter((s) => s.kind === 'drop').map((s) => s.id)).toEqual(['V2']);
    expect(cfg.shippingPauses.offsetSec).toEqual([900]);
  });

  it('keeps the first k floor slots of every module', () => {
    const cfg = derivePalletYardConfig(composeYard(4), { SlotsPerModule: 1 });
    expect(cfg.stations.filter((s) => s.kind === 'buffer').map((s) => s.id)).toEqual(['P1', 'P4', 'P7', 'P10']);
  });

  it('maps a load to the takt interval; 0 Pal/h disables the output', () => {
    const cfg = derivePalletYardConfig(DEFAULT_YARD, { 'StationRatePerHour.A2': 60 });
    expect(cfg.production.intervalPerOutput).toEqual([90, 60]);
    expect(intervalOfRate(0)).toBe(Infinity);
  });
});

describe('validateYardComponent', () => {
  it('needs one active output and one active input, a sane pause plan, threshold < target', () => {
    expect(validateYardComponent({ Size: 2 })).toEqual({});
    expect(Object.keys(validateYardComponent({ Size: 2, 'StationActive.A1': false, 'StationActive.A2': false })))
      .toEqual(['StationActive.A1']);
    expect(validateYardComponent({ Size: 2, 'StationActive.V1': false, 'StationActive.V2': false })['StationActive.V1']).toBeTruthy();
    expect(validateYardComponent({ 'ShippingEverySec': 600, 'ShippingDurationSec': 600 })['ShippingDurationSec']).toBeTruthy();
    expect(validateYardComponent({ 'BatteryThreshold': 80, 'BatteryTarget': 80 })['BatteryThreshold']).toBeTruthy();
  });
});

describe('takt — live load change (plan-630 §2.13, Gate R1 #6)', () => {
  const prod = () => ({ intervalSec: 90, phaseSec: [0, 45], intervalPerOutput: [90, 90] });

  it('re-bases on the last release: nextAt = max(now, last + new interval)', () => {
    const p = prod();
    const s = createTakt(p, 0);
    expect(taktDue(s, p, 0, true)).toBe(true);           // released at 0, next at 90
    p.intervalPerOutput[0] = 60;
    retimeTakt(s, p, 30);
    expect(s.nextAt).toBe(60);
    p.intervalPerOutput[0] = 20;
    retimeTakt(s, p, 30);
    expect(s.nextAt).toBe(30);                          // last + 20 already passed → now
  });

  it('0 Pal/h shuts both release paths and drops a blocked takt; 0 → x plans exactly one instant', () => {
    const p = prod();
    const s = createTakt(p, 1);
    expect(taktDue(s, p, 45, false)).toBe(false);        // blocked at its first instant
    expect(s.blocked).toBe(true);
    p.intervalPerOutput[1] = Infinity;
    retimeTakt(s, p, 50);
    expect(s).toMatchObject({ disabled: true, blocked: false, nextAt: null });
    expect(taktHeadFree(s, p, 51)).toBe(false);         // the freed head releases nothing
    expect(taktDue(s, p, 1000, true)).toBe(false);
    p.intervalPerOutput[1] = 90;
    retimeTakt(s, p, 200);
    expect(s).toMatchObject({ disabled: false, nextAt: 200 });
    expect(intervalOf(p, 1)).toBe(90);
  });

  it('an output configured at 0 Pal/h starts disabled', () => {
    const p = { ...prod(), intervalPerOutput: [Infinity, 90] };
    expect(createTakt(p, 0)).toMatchObject({ disabled: true, nextAt: null });
  });
});

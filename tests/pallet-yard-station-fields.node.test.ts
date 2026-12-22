// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { getRegisteredSchema } from '../src/core/engine/rv-component-registry';
import { checkFieldValue, readComponentField, writeComponentField, unsetComponentField } from '../src/core/params/rv-param-field';
import { createParamApplyService, viewerParamFieldEnv, type FieldOp, type ParamApplyViewer } from '../src/core/params/rv-param-apply';
import { composeYard } from '../src/plugins/models/PalletYard/yard-compose';
import { YARD_FIELDS, yardFieldEntries, readYardStationFields } from '../src/plugins/models/PalletYard/yard-fields';
import { registerPalletYardSchema, setActiveYardPlanning, validateYardComponent } from '../src/plugins/models/PalletYard/yard-schema';
import type { YardPlanning } from '../src/plugins/models/PalletYard/yard-planning';
import { derivePalletYardConfig } from '../src/plugins/models/PalletYard/parameters';

registerPalletYardSchema();
afterEach(() => setActiveYardPlanning(null));
const op = (field: string, value: number | boolean): FieldOp => ({
  address: '#palletyard-root', component: 'PalletYard', field, op: 'set', value,
});
function fixture(fields: Record<string, unknown> = {}) {
  const node = new Group();
  node.userData.realvirtual = { PalletYard: { Size: 2, ...fields } };
  const extras = (): Record<string, unknown> => node.userData.realvirtual.PalletYard;
  const plugin = { yard: composeYard(2), yardExtras: extras, rebuildYard: vi.fn(async (size: number) => {
    plugin.yard = composeYard(size);
  }) };
  setActiveYardPlanning(plugin as unknown as YardPlanning);
  const reset = vi.fn();
  const viewer = { isSimulationPaused: false, setSimulationPaused() {}, resetSimulation: reset,
    structuralEdit: async (fn: () => Promise<void>) => fn(), registry: { getNodeByAddress: () => node },
  } as unknown as ParamApplyViewer;
  const service = createParamApplyService({ viewer, documentLoadId: () => 'station-fields', signal: () => new AbortController().signal });
  return { node, extras, plugin, reset, service };
}

describe('PalletYard station field schema and admission', () => {
  it('expands exactly the composition stations, in numeric id order, from one family table', () => {
    for (const size of [2, 4]) {
      const entries = yardFieldEntries(composeYard(size)).filter(([, def]) => def.family);
      expect(entries.filter(([, def]) => def.family === 'pick').map(([field]) => field))
        .toEqual(Array.from({ length: size }, (_, i) => `StationRatePerHour.A${i + 1}`));
      expect(entries.filter(([, def]) => def.family === 'station')).toHaveLength(size * 2);
      expect(entries.some(([field]) => field.endsWith(`A${size + 1}`))).toBe(false);
      for (const [field, def] of entries) {
        expect(getRegisteredSchema('PalletYard')![field]).toEqual(def.schema);
        expect(def.schema.default).toBe(def.family === 'pick' ? 40 : true);
        expect(def.effect).toBe(def.family === 'pick' ? 'live' : 'reset');
      }
    }
    expect(YARD_FIELDS.StationRatePerHour.schema).toMatchObject({ type: 'number', unit: 'Pal/h', min: 0, max: 120, default: 40 });
  });

  it('admits every existing leaf for variants and supplies absent experiment defaults', () => {
    const f = fixture();
    for (const [field, def] of yardFieldEntries(f.plugin.yard).filter(([, d]) => d.family)) {
      const value = def.schema.type === 'number' ? 65.5 : false;
      expect(f.service.checkValue('PalletYard', field, value)).toMatchObject({ ok: true, mode: 'rebuild', info: { default: def.schema.default } });
      expect(f.service.checkValue('PalletYard', field, null).ok).toBe(true);
      expect(f.service.readBase({ address: '#palletyard-root', component: 'PalletYard', field })).toEqual({ kind: 'absent' });
    }
    expect(readYardStationFields(f.plugin.yard)).toEqual({
      'StationRatePerHour.A1': 40, 'StationRatePerHour.A2': 40,
      'StationActive.A1': true, 'StationActive.A2': true, 'StationActive.V1': true, 'StationActive.V2': true,
    });
  });

  it('refuses unknown ids, non-output rates, wrong types and rates outside the bounds', () => {
    for (const field of ['StationRatePerHour.A99', 'StationRatePerHour.V1', 'StationActive.P1', 'StationActive.unknown']) {
      expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', field, 50).ok, field).toBe(false);
    }
    expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', 'StationRatePerHour.A99', null).ok).toBe(true);
    for (const field of ['StationRatePerHour.V1', 'StationActive.P1', 'StationActive.unknown']) {
      expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', field, null).ok, field).toBe(false);
    }
    for (const value of [-1, 121, Infinity, NaN, true, '40']) {
      expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', 'StationRatePerHour.A1', value).ok).toBe(false);
    }
    for (const value of [0, 1, 'false']) {
      expect(checkFieldValue(viewerParamFieldEnv, 'PalletYard', 'StationActive.V1', value).ok).toBe(false);
    }
    expect(validateYardComponent({ Size: 2, 'StationRatePerHour.A3': 60 })['StationRatePerHour.A3']).toBeTruthy();
    expect(validateYardComponent({ Size: 2, 'StationActive.V3': false })['StationActive.V3']).toBeTruthy();
    expect(validateYardComponent({ Size: 4, 'StationRatePerHour.A3': 60 })).toEqual({});
    expect(validateYardComponent({ 'StationActive.A1': 0 })['StationActive.A1']).toBeTruthy();
  });

  it('requires an active output and input against candidate size, using retained document values', () => {
    fixture({ 'StationActive.A1': false, 'StationActive.V1': false });
    expect(validateYardComponent({ 'StationActive.A2': false })['StationActive.A1']).toBeTruthy();
    expect(validateYardComponent({ 'StationActive.V2': false })['StationActive.V1']).toBeTruthy();
    expect(validateYardComponent({ Size: 4, 'StationActive.A2': false, 'StationActive.V2': false })).toEqual({});
  });

  it('distinguishes a dormant retained value from an explicit edit of that same value', () => {
    const f = fixture({ 'StationRatePerHour.A3': 70 });
    expect(validateYardComponent(f.extras(), '#palletyard-root', [op('ShippingEverySec', 600)])).toEqual({});
    expect(validateYardComponent(f.extras(), '#palletyard-root', [op('StationRatePerHour.A3', 70)])['StationRatePerHour.A3'])
      .toMatch(/2 modules/);
  });
});

describe('station fields in the effective configuration', () => {
  it('derives active stations and takt intervals from fields', () => {
    const yard = composeYard(2);
    const cfg = derivePalletYardConfig(yard, { 'StationRatePerHour.A1': 60, 'StationActive.A2': false });
    expect(cfg.production.intervalPerOutput).toEqual([60]);
    expect(cfg.stations.some(s => s.id === 'A2')).toBe(false);
    expect(derivePalletYardConfig(yard, { 'StationRatePerHour.A1': 0 }).production.intervalPerOutput?.[0]).toBe(Infinity);
  });

  it('uses defaults for unusable stored scalars without coercion or document writes', () => {
    const fields = Object.freeze({ 'StationRatePerHour.A1': '60', 'StationRatePerHour.A2': Infinity, 'StationActive.V1': 0 });
    expect(readYardStationFields(composeYard(2), fields)).toEqual(readYardStationFields(composeYard(2)));
  });

  it('keeps dormant authored values flat and unchanged through a 2 → 4 → 2 apply round trip', async () => {
    const f = fixture({ 'StationRatePerHour.A3': 73, 'StationActive.V3': false });
    const stationValues = () => Object.fromEntries(Object.entries(f.extras()).filter(([key]) => key.includes('.')));
    const original = stationValues();
    expect(derivePalletYardConfig(f.plugin.yard, f.extras()).production.intervalPerOutput).toEqual([90, 90]);
    for (const size of [4, 2]) {
      expect((await f.service.apply([op('Size', size)], { origin: 'variant' })).ok).toBe(true);
      const cfg = derivePalletYardConfig(f.plugin.yard, f.extras());
      expect(cfg.production.intervalPerOutput).toHaveLength(size);
      if (size === 4) {
        expect(cfg.production.intervalPerOutput?.[2]).toBeCloseTo(3600 / 73);
        expect(cfg.stations.some(s => s.id === 'V3')).toBe(false);
      }
      expect(stationValues()).toEqual(original);
      expect(f.extras()).not.toHaveProperty('StationRatePerHour');
    }
  });
});

// These assertions deliberately exercise the real core seam; they require the
// flat-storage / dotted-candidate core handoff, never a PalletYard substitute writer.
describe('station variant apply through the parameter service', () => {
  it('writes, reads and unsets the same flat key as the Inspector', () => {
    const f = fixture();
    writeComponentField(f.node, 'PalletYard', 'StationRatePerHour.A1', 65);
    expect(f.extras()['StationRatePerHour.A1']).toBe(65);
    expect(f.extras()).not.toHaveProperty('StationRatePerHour');
    expect(readComponentField(f.node, 'PalletYard', 'StationRatePerHour.A1')).toBe(65);
    expect(unsetComponentField(f.node, 'PalletYard', 'StationRatePerHour.A1')).toBe(true);
    expect(f.extras()).toEqual({ Size: 2 });
  });

  it('admits Size 4 and an A3 rate together, but refuses A3 at Size 2', async () => {
    const f = fixture();
    const refused = await f.service.apply([op('StationRatePerHour.A3', 70)], { origin: 'variant' });
    expect(refused).toMatchObject({ ok: false, error: 'invalid' });
    expect(refused.detail).toMatch(/Station.*2 modules/);
    expect((await f.service.apply([op('Size', 4), op('StationRatePerHour.A3', 70)], { origin: 'variant' })).ok).toBe(true);
    expect(f.extras()).toEqual({ Size: 4, 'StationRatePerHour.A3': 70 });
  });

  it('resets once without rebuilding for rate + active, validates cross rules, and restores absent defaults on unset', async () => {
    const f = fixture();
    expect((await f.service.apply([op('StationRatePerHour.A1', 60), op('StationActive.V2', false)], { origin: 'experiment' })).ok).toBe(true);
    expect(f.reset).toHaveBeenCalledTimes(1);
    expect(f.plugin.rebuildYard).not.toHaveBeenCalled();
    expect(f.extras()).toEqual({ Size: 2, 'StationRatePerHour.A1': 60, 'StationActive.V2': false });
    expect(await f.service.apply([op('StationActive.V1', false)], { origin: 'variant' })).toMatchObject({ ok: false, error: 'invalid' });
    expect(f.extras()['StationActive.V1']).toBeUndefined();
    expect((await f.service.apply([{ address: '#palletyard-root', component: 'PalletYard', field: 'StationRatePerHour.A1', op: 'unset' }], { origin: 'variant' })).ok).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(f.extras(), 'StationRatePerHour.A1')).toBe(false);
    expect(readYardStationFields(f.plugin.yard, f.extras())['StationRatePerHour.A1']).toBe(40);
  });
});

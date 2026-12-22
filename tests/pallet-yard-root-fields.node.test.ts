// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { getRegisteredSchema, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { createParamApplyService, viewerParamFieldEnv, type FieldOp, type ParamApplyViewer } from '../src/core/params/rv-param-apply';
import { checkFieldValue, paramFieldResolverOf, paramValidatorOf, registerParamValidator } from '../src/core/params/rv-param-field';
import { getMaterialFlow } from '../src/core/material-flow/registry';
import '../src/behaviors/Source';
import { DEFAULT_YARD, composeYard, defaultVehiclesFor, maxVehiclesFor, SIZE_MAX } from '../src/plugins/models/PalletYard/yard-compose';
import { YARD_FIELDS, readYardFields } from '../src/plugins/models/PalletYard/yard-fields';
import { registerPalletYardSchema, setActiveYardPlanning, validateYardComponent } from '../src/plugins/models/PalletYard/yard-schema';
import type { YardPlanning } from '../src/plugins/models/PalletYard/yard-planning';
import { derivePalletYardConfig } from '../src/plugins/models/PalletYard/parameters';

registerPalletYardSchema();
afterEach(() => setActiveYardPlanning(null));
const check = (field: string, value: number | null) => checkFieldValue(viewerParamFieldEnv, 'PalletYard', field, value);
const op = (field: string, value: number): FieldOp => ({ address: '#palletyard-root', component: 'PalletYard', field, op: 'set', value });

function fixture(fields: Record<string, unknown> = {}) {
  const node = new Group();
  node.userData.realvirtual = { PalletYard: { Size: 2, ...fields } };
  const extras = () => node.userData.realvirtual.PalletYard;
  const rebuild = vi.fn(async () => {});
  setActiveYardPlanning({ yard: DEFAULT_YARD, yardExtras: extras, rebuildYard: rebuild } as unknown as YardPlanning);
  const reset = vi.fn();
  const viewer = {
    isSimulationPaused: false, setSimulationPaused() {}, resetSimulation: reset,
    structuralEdit: async (fn: () => Promise<void>) => fn(),
    registry: { getNodeByAddress: () => node },
  } as unknown as ParamApplyViewer;
  const service = createParamApplyService({ viewer, documentLoadId: () => 'yard', signal: () => new AbortController().signal });
  return { service, rebuild, reset, extras };
}

describe('PalletYard root field admission', () => {
  it('keeps Source admission above a schema maximum when its type has no field resolver', () => {
    expect(getMaterialFlow('Source')?.schema).toHaveProperty('Interval');
    expect(paramFieldResolverOf('Source')).toBeUndefined();
    const schema = { ...getRegisteredSchema('Source')! };
    // Source has no built-in maximum. Add a test-only descriptor bound to the
    // real material-flow type, then restore it; schema bounds alone never opted in.
    registerComponentSchema('Source', { ...schema, Interval: { ...schema.Interval, max: 120 } });
    try {
      expect(getRegisteredSchema('Source')!.Interval.max).toBe(120);
      const verdict = checkFieldValue(viewerParamFieldEnv, 'Source', 'Interval', 121);
      expect(verdict).toMatchObject({ ok: true, mode: 'des-extras' });
      if (verdict.ok) expect(verdict.info).not.toHaveProperty('max');
    } finally { registerComponentSchema('Source', schema); }
  });

  it('uses schema bounds at admission and leaves the size-dependent fleet limit to the validator', async () => {
    expect(check('BatteryThreshold', 96)).toMatchObject({ ok: false, reason: 'out-of-range' });
    const f = fixture();
    const max = maxVehiclesFor(SIZE_MAX);
    const aboveTwo = maxVehiclesFor(2) + 1;
    expect(check('VehicleCount', max)).toMatchObject({ ok: true, info: { min: 1, max } });
    expect(getRegisteredSchema('PalletYard')!.VehicleCount.max).toBe(max);
    expect(check('VehicleCount', max + 1)).toMatchObject({ ok: false, reason: 'out-of-range' });
    expect(f.service.checkValue('PalletYard', 'VehicleCount', aboveTwo)).toMatchObject({ ok: true });
    const validator = vi.fn(paramValidatorOf('PalletYard')!);
    registerParamValidator('PalletYard', validator);
    try {
      const result = await f.service.apply([op('VehicleCount', aboveTwo)], { origin: 'variant' });
      expect(result).toMatchObject({ ok: false, error: 'invalid' });
      expect(validator).toHaveBeenCalledTimes(1);
      expect(validator.mock.results[0].value).toHaveProperty('VehicleCount');
      expect(f.extras()).toEqual({ Size: 2 });
    } finally { registerParamValidator('PalletYard', validateYardComponent); }
  });
  it.each([
    ['Size', 4, [0, 17, 2.5]],
    ['SlotsPerModule', 1, [-1, 4, 1.5]],
    ['ShippingEverySec', 600.5, [-1, 0, Infinity]],
    ['ShippingDurationSec', 20.5, [-1, Infinity]],
    ['BatteryThreshold', 25.5, [4, 96, NaN]],
    ['BatteryTarget', 85.5, [4, 96, NaN]],
  ] as const)('%s is editable, variable, bounded and has the schema default', (field, valid, invalid) => {
    expect(check(field, valid)).toMatchObject({ ok: true, mode: 'rebuild' });
    expect(check(field, null).ok).toBe(true);
    for (const value of invalid) expect(check(field, value).ok, String(value)).toBe(false);
    const schema = getRegisteredSchema('PalletYard')![field];
    expect(schema.readonly).not.toBe(true);
    expect(schema).toEqual(YARD_FIELDS[field].schema);
    expect(check(field, valid)).toMatchObject({ info: { default: schema.default } });
  });

  it('checks cross rules against the document and defaults when the candidate omits a field', () => {
    expect(validateYardComponent({ BatteryThreshold: 80 })).toHaveProperty('BatteryThreshold');
    expect(validateYardComponent({ ShippingDurationSec: 1200 })).toHaveProperty('ShippingDurationSec');
    expect(validateYardComponent({ ShippingEverySec: 0 })).toHaveProperty('ShippingEverySec');
    expect(validateYardComponent({ Size: 2.5 })).toHaveProperty('Size');
    expect(validateYardComponent({ Size: 2, VehicleCount: 9 })).toHaveProperty('VehicleCount');
    fixture({ BatteryTarget: 60, ShippingEverySec: 500 });
    expect(validateYardComponent({ BatteryThreshold: 60 })).toHaveProperty('BatteryThreshold');
    expect(validateYardComponent({ ShippingDurationSec: 500 })).toHaveProperty('ShippingDurationSec');
    expect(validateYardComponent({ BatteryThreshold: 59, ShippingDurationSec: 499 })).toEqual({});
  });

  it('validates VehicleCount-only, Size-only and joint candidates against the candidate Size', () => {
    const aboveTwo = maxVehiclesFor(2) + 1;
    expect(validateYardComponent({ VehicleCount: aboveTwo })).toHaveProperty('VehicleCount');
    fixture({ Size: 4, VehicleCount: aboveTwo });
    expect(validateYardComponent({ VehicleCount: aboveTwo })).toEqual({});
    expect(validateYardComponent({ Size: 2 })).toHaveProperty('VehicleCount');
    expect(validateYardComponent({ Size: 4, VehicleCount: aboveTwo })).toEqual({});
    expect(validateYardComponent({ Size: 2, VehicleCount: aboveTwo })).toHaveProperty('VehicleCount');
    fixture({ Size: 2 });
    expect(validateYardComponent({ VehicleCount: aboveTwo })).toHaveProperty('VehicleCount');
    expect(validateYardComponent({ Size: 4 })).toEqual({});
  });
});

describe('PalletYard root fields are the runtime source', () => {
  it('missing fields keep the previous default configuration without mutating document data', () => {
    const document = Object.freeze({ Size: 2 });
    const cfg = derivePalletYardConfig(DEFAULT_YARD, document);
    const { intervalPerOutput, ...production } = cfg.production;
    expect({ ...cfg, production }).toEqual(DEFAULT_YARD.config);
    expect(intervalPerOutput).toEqual([90, 90]);
    expect(document).toEqual({ Size: 2 });
  });

  it('uses authored root fields for the run configuration', () => {
    const cfg = derivePalletYardConfig(DEFAULT_YARD, { SlotsPerModule: 1, ShippingEverySec: 700,
      ShippingDurationSec: 100, BatteryThreshold: 20, BatteryTarget: 70 });
    expect(cfg.shippingPauses).toMatchObject({ everySec: 700, durationSec: 100 });
    expect(cfg.battery).toMatchObject({ threshold: 20, target: 70 });
    expect(cfg.stations.filter(s => s.kind === 'buffer').map(s => s.id)).toEqual(['P1', 'P4']);
  });

  it('unusable data falls back without throwing, including invalid pairs', () => {
    expect(readYardFields({ Size: '4', SlotsPerModule: 1.5, ShippingEverySec: Infinity,
      ShippingDurationSec: -1, BatteryThreshold: 100, BatteryTarget: null })).toEqual(readYardFields());
    expect(readYardFields({ ShippingEverySec: 100, ShippingDurationSec: 100, BatteryThreshold: 90, BatteryTarget: 80 }))
      .toEqual(readYardFields());
  });
});

describe('PalletYard variant apply effects', () => {
  it('applies Size and a count beyond the old size limit together with exactly one rebuild', async () => {
    const f = fixture();
    const count = maxVehiclesFor(2) + 1;
    expect(count).toBeLessThanOrEqual(maxVehiclesFor(4));
    const result = await f.service.apply([op('Size', 4), op('VehicleCount', count)], { origin: 'variant' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(f.rebuild).toHaveBeenCalledTimes(1);
    expect(f.rebuild.mock.calls[0]).toEqual([4, count, expect.anything(), expect.anything()]);
    expect(f.reset).toHaveBeenCalledTimes(1);
    expect(f.extras()).toEqual({ Size: 4, VehicleCount: count });
  });

  it('refuses an apply that reduces Size below the authored fleet capacity and restores the fields', async () => {
    const count = maxVehiclesFor(2) + 1;
    const f = fixture({ Size: 4, VehicleCount: count });
    const result = await f.service.apply([op('Size', 2)], { origin: 'variant' });
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
    expect(result.detail).toMatch(/VehicleCount: At most/);
    expect(f.extras()).toEqual({ Size: 4, VehicleCount: count });
    // Transaction validation commits nothing and restores any prepared structure.
    expect(f.rebuild).toHaveBeenCalledTimes(2);
    expect(f.reset).toHaveBeenCalledTimes(1);
  });

  it('two live/reset fields reset once and do not rebuild; unset uses the schema default', async () => {
    const f = fixture();
    expect((await f.service.apply([op('ShippingEverySec', 600), op('SlotsPerModule', 1)], { origin: 'variant' })).ok).toBe(true);
    expect(f.reset).toHaveBeenCalledTimes(1);
    expect(f.rebuild).not.toHaveBeenCalled();
    expect(readYardFields(f.extras())).toMatchObject({ SlotsPerModule: 1, ShippingEverySec: 600 });
    expect((await f.service.apply([{ address: '#palletyard-root', component: 'PalletYard', field: 'ShippingEverySec', op: 'unset' }], { origin: 'variant' })).ok).toBe(true);
    expect(f.extras()).not.toHaveProperty('ShippingEverySec');
    expect(readYardFields(f.extras()).ShippingEverySec).toBe(1200);
  });

  it('Size rebuilds once with a fleet that fits; a missing count follows the new size', async () => {
    const f = fixture();
    expect((await f.service.apply([op('Size', 4)], { origin: 'variant' })).ok).toBe(true);
    expect(f.reset).toHaveBeenCalledTimes(1);
    expect(f.rebuild).toHaveBeenCalledTimes(1);
    expect(f.rebuild.mock.calls[0]).toEqual([4, defaultVehiclesFor(4), expect.anything(), expect.anything()]);
    expect(f.extras().Size).toBe(4);
    expect(composeYard(4).counts.vehicles).toBe(defaultVehiclesFor(4));
  });

  it('refuses invalid pairs without writing or rebuilding', async () => {
    const f = fixture();
    for (const ops of [[op('BatteryThreshold', 80), op('BatteryTarget', 80)],
      [op('ShippingEverySec', 600), op('ShippingDurationSec', 600)]]) {
      expect(await f.service.apply(ops, { origin: 'experiment' })).toMatchObject({ ok: false, error: 'invalid' });
      expect(f.extras()).toEqual({ Size: 2 });
    }
    expect(f.rebuild).not.toHaveBeenCalled();
  });

  it('validates an unset against the schema default, rather than the previous document value', async () => {
    const f = fixture({ ShippingEverySec: 2000, ShippingDurationSec: 1500 });
    const original = paramValidatorOf('PalletYard')!;
    const validator = vi.fn(original);
    registerParamValidator('PalletYard', validator);
    try {
      const result = await f.service.apply([{ address: '#palletyard-root', component: 'PalletYard',
        field: 'ShippingEverySec', op: 'unset' }], { origin: 'variant' });
      expect(validator).toHaveBeenCalledTimes(1);
      const candidate = validator.mock.calls[0][0];
      expect(Object.prototype.hasOwnProperty.call(candidate, 'ShippingEverySec')).toBe(true);
      expect(candidate.ShippingEverySec).toBeUndefined();
      // The default cycle is 1200 s: the retained 1500 s duration must be refused.
      expect(validator.mock.results[0].value).toHaveProperty('ShippingDurationSec');
      expect(result).toMatchObject({ ok: false, error: 'invalid' });
      expect(f.extras()).toMatchObject({ ShippingEverySec: 2000, ShippingDurationSec: 1500 });
      expect(f.rebuild).not.toHaveBeenCalled();
    } finally { registerParamValidator('PalletYard', original); }
  });
});

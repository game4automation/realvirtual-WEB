// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createParamApplyService, type ParamApplyViewer } from '../../src/core/params/rv-param-apply';
import {
  readBaseValue, readComponentField, writeComponentField, unsetComponentField,
  registerParamFieldResolver, registerParamValidator,
  type ComponentFieldHost, type FieldOp, type ParamFieldEnv, type ParamValidator,
} from '../../src/core/params/rv-param-field';

const FLAT = 'FlatFieldsFixture';
const NESTED = 'NestedFieldsFixture';
const ENV_ONLY = 'EnvironmentFieldsFixture';
const offs: Array<() => void> = [];
const set = (component: string, field: string, value: number | boolean): FieldOp => ({
  address: '#fields', component, field, op: 'set', value,
});
const unset = (component: string, field: string): FieldOp => ({
  address: '#fields', component, field, op: 'unset',
});

beforeEach(() => {
  offs.push(registerParamFieldResolver(FLAT, (_component, field) => {
    if (field === 'Plain') return { type: 'number' };
    if (field === 'Flags.enabled') return { type: 'boolean', storage: 'flat', default: true };
    if (field === 'Values.speed' || field === 'New.limit') return { type: 'number', storage: 'flat', default: 1 };
    return null;
  }));
  offs.push(registerParamFieldResolver(NESTED, (_component, field) => field === 'Values.speed' ? { type: 'number' } : null));
});
afterEach(() => { for (const off of offs.splice(0)) off(); });

function fixture() {
  const components: Record<string, Record<string, unknown>> = {
    [FLAT]: { 'Values.speed': 10, 'Flags.enabled': true, Plain: 2, Values: { speed: 81 } },
    [NESTED]: { Values: { speed: 3 }, 'Values.speed': 99 },
    [ENV_ONLY]: { Values: { speed: 4 }, 'Values.speed': 98 },
  };
  const node: ComponentFieldHost = { userData: { realvirtual: components } };
  const reconfigure = vi.fn(() => {});
  const reset = vi.fn();
  const viewer = {
    isSimulationPaused: false, setSimulationPaused() {}, resetSimulation: reset,
    structuralEdit: async (fn: () => Promise<void>) => fn(),
    simulationKernel: { mode: 'continuous', desControl: () => ({ reconfigureFromExtras: reconfigure }) },
    registry: { getNodeByAddress: (id: string) => id === 'fields' ? node : null },
  } as unknown as ParamApplyViewer;
  const env: ParamFieldEnv = {
    // Environment metadata cannot opt storage in: only a type resolver can.
    fieldInfo: (component, field) => component === ENV_ONLY && field === 'Values.speed'
      ? { type: 'number', storage: 'flat' } : null,
    applyPathOf: component => [FLAT, NESTED, ENV_ONLY].includes(component) ? 'des-extras' : null,
  };
  const service = createParamApplyService({ viewer, env, documentLoadId: () => 'flat-fields',
    signal: () => new AbortController().signal });
  return { components, node, reconfigure, reset, service };
}

describe('resolver-owned flat field storage', () => {
  it('reads, captures, writes and unsets the literal key, leaving the nested object untouched', () => {
    const f = fixture();
    expect(readComponentField(f.node, FLAT, 'Values.speed')).toBe(10);
    expect(readBaseValue(f.node, FLAT, 'Values.speed')).toEqual({ kind: 'value', value: 10 });
    expect(writeComponentField(f.node, FLAT, 'Values.speed', 20)).toBe(true);
    expect(writeComponentField(f.node, FLAT, 'Values.speed', 20)).toBe(false);
    expect(f.components[FLAT]['Values.speed']).toBe(20);
    expect(f.components[FLAT].Values).toEqual({ speed: 81 });
    expect(unsetComponentField(f.node, FLAT, 'Values.speed')).toBe(true);
    expect(unsetComponentField(f.node, FLAT, 'Values.speed')).toBe(false);
    expect(readComponentField(f.node, FLAT, 'Values.speed')).toBeUndefined();
    expect(readBaseValue(f.node, FLAT, 'Values.speed')).toEqual({ kind: 'absent' });
    expect(f.components[FLAT].Values).toEqual({ speed: 81 });
    expect(Object.prototype.hasOwnProperty.call(f.components[FLAT], 'Values.speed')).toBe(false);
  });

  it('creates a missing flat field in the same writer and only reads or deletes own properties', () => {
    const f = fixture();
    f.components[FLAT] = Object.create({ 'Values.speed': 44 }) as Record<string, unknown>;
    expect(readComponentField(f.node, FLAT, 'Values.speed')).toBeUndefined();
    expect(unsetComponentField(f.node, FLAT, 'Values.speed')).toBe(false);
    expect(writeComponentField(f.node, FLAT, 'Values.speed', 12)).toBe(true);
    expect(Object.keys(f.components[FLAT])).toEqual(['Values.speed']);
    expect(unsetComponentField(f.node, FLAT, 'Values.speed')).toBe(true);
    expect(Object.keys(f.components[FLAT])).toEqual([]);
    expect(f.components[FLAT]['Values.speed']).toBe(44); // The inherited value was not deleted.
  });

  it('preserves nested dotted-path reads, writes and cleanup without the resolver opt-in', () => {
    const f = fixture();
    expect(readComponentField(f.node, NESTED, 'Values.speed')).toBe(3);
    expect(writeComponentField(f.node, NESTED, 'Values.speed', 6)).toBe(true);
    expect(f.components[NESTED]).toEqual({ Values: { speed: 6 }, 'Values.speed': 99 });
    expect(unsetComponentField(f.node, NESTED, 'Values.speed')).toBe(true);
    expect(f.components[NESTED]).toEqual({ 'Values.speed': 99 });
    expect(readComponentField(f.node, NESTED, 'Values.speed')).toBeUndefined();
    expect(writeComponentField(f.node, NESTED, 'Values.speed', 7)).toBe(true);
    expect(f.components[NESTED]).toEqual({ Values: { speed: 7 }, 'Values.speed': 99 });
    f.components[NESTED].Values = 8;
    expect(() => writeComponentField(f.node, NESTED, 'Values.speed', 9)).toThrow('is not an object');
    expect(f.components[NESTED].Values).toBe(8);
  });

  it('does not enable flat storage through the admission environment alone', async () => {
    const f = fixture();
    expect((await f.service.apply([set(ENV_ONLY, 'Values.speed', 9)], { origin: 'variant' })).ok).toBe(true);
    expect(f.components[ENV_ONLY]).toEqual({ Values: { speed: 9 }, 'Values.speed': 98 });
    expect(f.service.readBase({ address: '#fields', component: ENV_ONLY, field: 'Values.speed' }))
      .toEqual({ kind: 'value', value: 9 });
  });
});

describe('flat fields through the parameter apply service', () => {
  it('passes each component validator its ops in write order, with an own undefined property for unset', async () => {
    const f = fixture();
    const ops = [set(FLAT, 'Values.speed', 20), set(NESTED, 'Values.speed', 5),
      unset(FLAT, 'Flags.enabled'), set(FLAT, 'Plain', 7)];
    const flatValidator = vi.fn<ParamValidator>((candidate, address, received) => {
      expect(address).toBe('#fields');
      expect(received).toEqual([ops[0], ops[2], ops[3]]);
      expect(received?.[0]).toBe(ops[0]);
      expect(candidate['Values.speed']).toBe(20);
      expect(Object.prototype.hasOwnProperty.call(candidate, 'Flags.enabled')).toBe(true);
      expect(candidate['Flags.enabled'] === undefined).toBe(true);
      expect(candidate.Plain).toBe(7);
      // Validation happens before any writes, including the interleaved type.
      expect(f.components[FLAT]['Values.speed']).toBe(10);
      expect(f.components[NESTED].Values).toEqual({ speed: 3 });
      return {};
    });
    // A two-parameter validator keeps its prior nested candidate behavior.
    const nestedValidator: ParamValidator = (candidate, address) => {
      expect(address).toBe('#fields');
      expect(candidate).toEqual({ Values: { speed: 3 }, 'Values.speed': 99 });
      return {};
    };
    offs.push(registerParamValidator(FLAT, flatValidator), registerParamValidator(NESTED, nestedValidator));
    expect((await f.service.apply(ops, { origin: 'experiment' })).ok).toBe(true);
    expect(flatValidator).toHaveBeenCalledTimes(1);
    expect(f.components[FLAT]).toEqual({ 'Values.speed': 20, Plain: 7, Values: { speed: 81 } });
    expect(f.components[NESTED]).toEqual({ Values: { speed: 5 }, 'Values.speed': 99 });
    expect(f.reset).toHaveBeenCalledTimes(1);
  });

  it('restores existing and absent flat bases after a failure following the writes', async () => {
    const f = fixture();
    const original = structuredClone(f.components);
    f.reconfigure.mockImplementationOnce(() => {
      expect(f.components[FLAT]).toEqual({ 'Values.speed': 20, 'New.limit': 5, Plain: 2, Values: { speed: 81 } });
      expect(f.components[NESTED].Values).toEqual({ speed: 6 });
      throw new Error('test: reconfiguration failed');
    });
    const result = await f.service.apply([set(FLAT, 'Values.speed', 20), set(FLAT, 'New.limit', 5),
      unset(FLAT, 'Flags.enabled'), set(NESTED, 'Values.speed', 6)], { origin: 'variant' });
    expect(result).toMatchObject({ ok: false, error: 'rebuild-failed', written: [] });
    expect(result.detail).toContain('test: reconfiguration failed');
    expect(f.components).toEqual(original);
    expect(f.service.readBase({ address: '#fields', component: FLAT, field: 'Values.speed' }))
      .toEqual({ kind: 'value', value: 10 });
    expect(f.service.readBase({ address: '#fields', component: FLAT, field: 'New.limit' })).toEqual({ kind: 'absent' });
    expect(f.reconfigure).toHaveBeenCalledTimes(2);
    expect(f.reset).toHaveBeenCalledTimes(1);
  });
});

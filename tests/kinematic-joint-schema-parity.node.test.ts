// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2281 (component-model rule 3) — fields the private mechanism consumes are schema
 * properties, so the dev parity check reports none of them as unhandled:
 * `KinematicJoint.FromNodeTransform` (was missing: "KinematicJoint.FromNodeTransform not in
 * rv-extras-validator" on every model with node-transform joints), `ForceRole`, `ForceSignal`,
 * the KinematicMechanism live fields and every DriveTrain field.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getConsumedFieldsFromSchema,
  loadSchemaFromSpec,
  registerComponentSchema,
} from '../src/core/engine/rv-component-registry';
import { printParitySummary, validateExtras } from '../src/core/engine/rv-extras-validator';

afterEach(() => vi.restoreAllMocks());

function parityWarnings(type: string, extras: Record<string, unknown>): string[] {
  registerComponentSchema(type, loadSchemaFromSpec(type));
  validateExtras(type, extras);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  printParitySummary();
  return warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(`${type}.`));
}

describe('plan-2281 — schema parity of the mechanism fields', () => {
  it('control: the parity check is active here and reports an unknown field', () => {
    const w = parityWarnings('KinematicTarget', { NotAField2281: 1 });
    expect(w.some((m) => m.includes('KinematicTarget.NotAField2281'))).toBe(true);
  });

  it('KinematicJoint.FromNodeTransform / ForceRole / ForceSignal are consumed', () => {
    expect(parityWarnings('KinematicJoint', {
      FromNodeTransform: true, ForceRole: 'ForceCarrying',
      ForceSignal: { type: 'ComponentReference', address: '#x', componentType: 'realvirtual.PLCInputFloat' },
    })).toEqual([]);
    const consumed = getConsumedFieldsFromSchema('KinematicJoint');
    expect(consumed).toEqual(expect.arrayContaining(['FromNodeTransform', 'ForceRole', 'ForceSignal']));
  });

  it('FromNodeTransform is a boolean defaulting to false', () => {
    const s = loadSchemaFromSpec('KinematicJoint');
    expect(s['FromNodeTransform']?.type).toBe('boolean');
    expect(s['FromNodeTransform']?.default).toBe(false);
    expect(s['ForceRole']?.default).toBe('Auto');
  });

  it('KinematicMechanism live fields carry units and bounds', () => {
    expect(parityWarnings('KinematicMechanism', { LiveForces: true, ForceWindow: 30, ForceSampleRate: 20 })).toEqual([]);
    const s = loadSchemaFromSpec('KinematicMechanism');
    expect(s['ForceWindow']).toMatchObject({ unit: 's', min: 5, max: 600, default: 30 });
    expect(s['ForceSampleRate']).toMatchObject({ unit: 'Hz', min: 1, max: 60, default: 20 });
    expect(s['LiveForces']?.default).toBe(false);
  });

  it('every DriveTrain field is consumed; inertias are kg·mm²', () => {
    expect(parityWarnings('DriveTrain', {
      FeedPerRevolution: 66, GearRatio: 1, Efficiency: 0.9, MotorInertia: 10, GearInertia: 0,
      RatedTorque: 0.5, PeakTorque: 1.9, MotorTorqueSignal: null, DataSource: '', Verified: false,
    })).toEqual([]);
    const s = loadSchemaFromSpec('DriveTrain');
    expect(s['MotorInertia']?.unit).toBe('kg*mm^2');
    expect(s['GearInertia']?.unit).toBe('kg*mm^2');
    expect(s['Efficiency']).toMatchObject({ min: 0.1, max: 1, default: 0.9 });
  });
});

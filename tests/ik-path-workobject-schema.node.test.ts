// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { MathUtils, Quaternion, Vector3 } from 'three';
import schema from '../schema/v1/rv-odt.json';
import { applySchema, getRawOdtDef, loadSchemaFromSpec, type ComponentSchema } from '../src/core/engine/rv-component-registry';
import { unityEulerDegToGltfQuaternion } from '../src/core/engine/rv-coordinate-utils';
import { gltfQuaternionToUnityEulerDeg } from '../src/core/engine/rv-coordinate-euler';
import { evalCondition, validateUiMeta, type FieldReader } from '../src/core/engine/rv-field-rules';
import type { Condition } from '../src/core/engine/rv-field-rule-types';
import { webOnlyFieldsOf } from '../src/core/engine/web-only-fields';
import { WEB_ONLY_FIELDS } from '../src/core/engine/web-only-fields-audit';
import { REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';

const fields = schema.$defs.IKPath.properties as Record<string, {
  $ref?: string; group?: string; signal?: string; default?: unknown;
  unsetValue?: unknown; visibleWhen?: Condition;
}>;
const coordinated = ['SignalHold', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ', 'WorkObjectA',
  'WorkObjectB', 'WorkObjectC', 'WorkObjectValid', 'WorkObjectHomePos', 'WorkObjectHomeRot',
  'TrackJumpLimit', 'TrackJumpLimitRot', 'InSyncTolerance', 'InSyncToleranceRot',
  'CarriageFollowMode', 'CarriageFollowRatio', 'CarriageLag', 'CarriageReserve', 'TrackFault', 'InSync'];
const poses = [
  { x: 0, y: 0, z: 0 }, { x: 31.25, y: -127.123456789, z: 73.987654321 },
  { x: 89.999999, y: 123, z: -67 }, { x: -89.999999, y: -133, z: 12 },
  { x: 90, y: 71, z: -23 }, { x: -90, y: -73, z: 19 },
  { x: 270, y: 330, z: 123 }, { x: -360, y: 360, z: -359.123456789 },
];
function quaternionError(a: Quaternion, b: Quaternion): number {
  return Math.min(Math.hypot(a.x-b.x, a.y-b.y, a.z-b.z, a.w-b.w),
    Math.hypot(a.x+b.x, a.y+b.y, a.z+b.z, a.w+b.w));
}

describe('plan-2561 V2 declarations', () => {
  it('declares exactly the additive V2 fields, defaults, ranges, directions and bake targets', () => {
    // plan-2585 Role Sample adds Role alongside the coordinated V2 fields.
    expect(webOnlyFieldsOf('IKPath')).toEqual([...coordinated, 'Role']);
    expect(WEB_ONLY_FIELDS.filter(f => f.component === 'IKPath').map(f => f.field)).toEqual([...coordinated, 'Role']);
    const runtime = loadSchemaFromSpec('IKPath');
    for (const name of coordinated) {
      const field = fields[name as keyof typeof fields];
      expect(field).toBeDefined();
      expect(field.group).toBe('Coordinated motion');
      expect(Object.hasOwn(field, 'default')).toBe(true);
      if ('$ref' in field && field.$ref === '#/$defs/ComponentReference') {
        const signal = name === 'TrackFault' || name === 'InSync' ? 'PLCInputBool'
          : name === 'SignalHold' || name === 'WorkObjectValid' ? 'PLCOutputBool' : 'PLCOutputFloat';
        expect(field).toMatchObject({ signal, default: null, unsetValue: null });
        expect(field).not.toHaveProperty('signalUnit');
        expect(runtime[name]).toMatchObject({ type: 'componentRef', signal, default: null });
        expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component: 'IKPath', field: name, kind: 'ref', bakeTarget: 'merge' });
      }
    }
    for (const [name, unit, def, min, max] of [
      ['TrackJumpLimit', 'mm', 50, 1, 1000], ['TrackJumpLimitRot', 'deg', 10, 0.1, 180],
      ['InSyncTolerance', 'mm', 1, 0.01, 100], ['InSyncToleranceRot', 'deg', 0.5, 0.01, 45],
      // plan-2645 D4/D7: signed ratio and externally driven carriage.
      ['CarriageFollowRatio', undefined, 0.6, -1, 1],
      ['CarriageLag', 's', 0, 0, 10],
    ] as const) expect(runtime[name]).toMatchObject({ type: 'number', default: def, min, max, ...(unit ? { unit } : {}) });
    expect(runtime.CarriageFollowMode).toMatchObject({ type: 'enum', default: 'Off', enumMap: { Off: 'Off', Ratio: 'Ratio', External: 'External' } });
    expect(runtime.CarriageReserve).toMatchObject({ type: 'boolean', default: false });
    expect(runtime.WorkObjectHomeRot).toMatchObject({ type: 'vector3', unityEuler: 'deg', min: -360, max: 360 });
    expect(runtime.WorkObjectHomePos).toMatchObject({ type: 'vector3', unityCoords: true });
  });

  it('shows stored WorkObject values even at defaults, and accepts the shared metadata without cycles', () => {
    const meta = Object.fromEntries(coordinated.map(name => [name, fields[name as keyof typeof fields]]));
    expect(validateUiMeta('IKPath', meta, undefined, new Set(Object.keys(fields)))).toEqual([]);
    const condition = fields.WorkObjectHomePos.visibleWhen as Condition;
    const read: FieldReader = () => undefined;
    read.hasStored = () => false;
    expect(evalCondition(condition, read)).toBe(false);
    for (const name of coordinated.filter(n => n !== 'SignalHold')) {
      read.hasStored = field => field === name;
      expect(evalCondition(condition, read), name).toBe(true);
    }
    for (const name of ['SignalHold', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ', 'WorkObjectA',
      'WorkObjectB', 'WorkObjectC', 'WorkObjectValid', 'TrackFault', 'InSync', 'CarriageFollowMode', 'CarriageFollowRatio']) {
      expect(fields[name], name).not.toHaveProperty('visibleWhen');
    }
    expect(validateUiMeta('IKPath', { WorkObjectHomePos: { visibleWhen: { field: 'missing', stored: true } } },
      undefined, new Set(Object.keys(fields)))).not.toEqual([]);
  });

  it.each([
    { field: 'WorkObjectHomeRot', stored: true },
    { all: [{ not: { any: [{ field: 'WorkObjectHomeRot', stored: false }] } }] },
  ] as Condition[])('rejects authored presence in command-side rules, including nested conditions: %j', when => {
    expect(validateUiMeta('IKPath', {}, [{ id: 'guard', rule: 'anySet', fields: ['WorkObjectHomeRot'],
      when, severity: 'error', message: 'Guard' }], new Set(Object.keys(fields))))
      .toContainEqual(expect.stringContaining('stored is only supported in visibleWhen'));
  });

  it.each(['unityCoords', 'sizeExtents'] as const)('rejects unityEuler combined with %s', keyword => {
    const property = getRawOdtDef('IKPath')!.properties!.WorkObjectHomeRot;
    const before = { ...property };
    try {
      Object.assign(property, { [keyword]: keyword === 'unityCoords' ? true : 'length-width-height' });
      expect(() => loadSchemaFromSpec('IKPath')).toThrow(/IKPath.WorkObjectHomeRot: unityEuler is mutually exclusive/);
    } finally {
      delete property[keyword]; Object.assign(property, before);
    }
  });
});

describe('shared Unity Euler component boundary (component-model 5/6)', () => {
  it.each([
    { euler: { x: 0, y: 90, z: 0 }, unity: [0, 0.7071067811865476, 0, 0.7071067811865476],
      gltf: [0, -0.7071067811865476, 0, 0.7071067811865476] },
    { euler: { x: 90, y: 90, z: 0 }, unity: [0.5, 0.5, -0.5, 0.5], gltf: [0.5, -0.5, 0.5, 0.5] },
    { euler: { x: 30, y: 60, z: 90 },
      unity: [0.5, 0.1830127018922193, 0.5, 0.6830127018922193],
      gltf: [0.5, -0.1830127018922193, -0.5, 0.6830127018922193] },
  ])('pins the independently derived Unity and glTF quaternion for $euler', ({ euler, unity, gltf }) => {
    // Hand-derived from Unity's left-handed ZXY extrinsic definition:
    // q = qY*qX*qZ, half-angle s/c; x=cy*sx*cz+sy*cx*sz,
    // y=sy*cx*cz-cy*sx*sz, z=cy*cx*sz-sy*sx*cz,
    // w=cy*cx*cz+sy*sx*sz. Values above are literal closed forms,
    // including X=90: (1/2,1/2,-1/2,1/2), not a second Euler implementation.
    // UnityGLTF mirrors (x,y,z,w) to (x,-y,-z,w).
    expect(gltf).toEqual([unity[0], -unity[1], -unity[2], unity[3]].map(v => v === 0 ? 0 : v));
    expect(quaternionError(unityEulerDegToGltfQuaternion(euler), new Quaternion().fromArray(gltf))).toBeLessThan(1e-12);
  });

  it.each(poses)('matches Quaternion.Euler ZXY and mirrors once: %j', pose => {
    // Independent multiplication order: parent Y * X * Z, followed by the
    // established UnityGLTF quaternion mirror, never PLC XYZ pose angles.
    const x = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), MathUtils.degToRad(pose.x));
    const y = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), MathUtils.degToRad(pose.y));
    const z = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), MathUtils.degToRad(pose.z));
    const expected = y.multiply(x).multiply(z);
    expected.y *= -1; expected.z *= -1;
    expect(quaternionError(unityEulerDegToGltfQuaternion(pose), expected)).toBeLessThan(1e-12);
  });

  it.each(poses)('round-trips file/runtime including gimbal-near angles: %j', pose => {
    const config = { WorkObjectHomePos: { x: 123.123456789, y: -456.987654321, z: 789.123456789 },
      WorkObjectHomeRot: pose };
    const descriptor = loadSchemaFromSpec('IKPath');
    const runtime: Record<string, unknown> = {};
    applySchema(runtime, descriptor, config);
    const rotation = runtime.WorkObjectHomeRot as Quaternion;
    expect(rotation.isQuaternion).toBe(true);
    expect((runtime.WorkObjectHomePos as Vector3).toArray()).toEqual([-config.WorkObjectHomePos.x, config.WorkObjectHomePos.y, config.WorkObjectHomePos.z]);
    const stored = gltfQuaternionToUnityEulerDeg(rotation);
    const reloaded: Record<string, unknown> = {};
    applySchema(reloaded, descriptor, { ...config, WorkObjectHomeRot: stored });
    expect(quaternionError(rotation, reloaded.WorkObjectHomeRot as Quaternion)).toBeLessThan(1e-6);
    expect(quaternionError(rotation, unityEulerDegToGltfQuaternion(gltfQuaternionToUnityEulerDeg(rotation)))).toBeLessThan(1e-6);
    const canonical = gltfQuaternionToUnityEulerDeg(rotation);
    for (const axis of ['x', 'y', 'z'] as const) {
      expect(canonical[axis]).toBeGreaterThanOrEqual(0); expect(canonical[axis]).toBeLessThan(360);
    }
    // Normal saves use authored values. They must not rewrite equivalent angle
    // representations or throw away a degree of freedom at exact gimbal lock.
    expect(JSON.parse(JSON.stringify(config))).toEqual(config);
  });

  it('restores canonical non-singular angles within 1e-6 degrees', () => {
    for (const pose of [{ x: 31, y: 133, z: 72 }, { x: 89.999999, y: 123, z: 67 }, { x: -89.999999, y: -133, z: 12 }]) {
      const restored = gltfQuaternionToUnityEulerDeg(unityEulerDegToGltfQuaternion(pose));
      for (const axis of ['x', 'y', 'z'] as const) {
        const delta = Math.abs(((restored[axis] - pose[axis] + 540) % 360) - 180);
        expect(delta).toBeLessThan(1e-6);
      }
    }
  });

  it('leaves a Vector3 without unityEuler unchanged and defaults to separate quaternion instances', () => {
    const descriptor: ComponentSchema = { Plain: { type: 'vector3' },
      Euler: { type: 'vector3', unityEuler: 'deg', default: { x: 0, y: 0, z: 0 } } };
    const a: Record<string, unknown> = {}, b: Record<string, unknown> = {};
    const raw = Object.freeze({ x: 10, y: 20, z: 30 });
    applySchema(a, descriptor, { Plain: raw }); applySchema(b, descriptor, {});
    expect((a.Plain as Vector3).toArray()).toEqual([10, 20, 30]);
    expect(raw).toEqual({ x: 10, y: 20, z: 30 });
    expect((a.Euler as Quaternion).toArray()).toEqual([0, -0, -0, 1]);
    expect(a.Euler).not.toBe(b.Euler);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import odt from '../schema/v1/rv-odt.json';
import { applySchema, getFieldDescriptor, getSchemaDefaults, loadSchemaFromSpec, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { RVKicker } from '../src/core/engine/rv-kicker';
import { RVResetZone } from '../src/core/engine/rv-reset-zone';
import { RVKeyBinding, KEY_BINDING_CODES } from '../src/core/engine/rv-key-binding';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { slotCommand, slotDeclared, slotFeedbackSource } from '../src/core/engine/rv-slot-io';
import { REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';
import { categoryOf } from '../src/core/engine/rv-component-category';

const TYPES = ['Kicker', 'ResetZone', 'KeyBinding'] as const;
const EDITORS = new Set(['boolean', 'number', 'enum', 'vector3', 'componentRef']);
afterEach(() => { RVKicker.clearAll(); RVResetZone.clearAll(); RVKeyBinding.clearAll(); });

function context(store = new SignalStore()): ComponentContext {
  return { signalStore: store, reapply: new SignalReapplyRegistry() } as ComponentContext;
}

describe('physics interaction component schema (plan-2738 P2a)', () => {
  it.each(TYPES)('%s declares every property, default and a real editor', type => {
    expect(odt.components[type]).toEqual({ $ref: `#/$defs/${type}` });
    const schema = loadSchemaFromSpec(type);
    expect(Object.keys(schema)).toEqual(Object.keys(odt.$defs[type].properties));
    const defaults = getSchemaDefaults(type);
    for (const [field, desc] of Object.entries(schema)) {
      expect(desc.type, `${type}.${field}`).toBeTruthy();
      expect(Object.hasOwn(defaults, field), `${type}.${field} default`).toBe(true);
      expect(EDITORS.has(desc.type) || (desc.type === 'json' && !!desc.enumItems), `${type}.${field} editor`).toBe(true);
      expect(getFieldDescriptor(type, field)).toBeDefined();
    }
  });

  it.each([
    ['Kicker', 'KickSpeed', 'mm/s', 4000, 0, 10000],
    ['Kicker', 'MinIntervalMs', 'ms', 80, 0, 1000],
    ['ResetZone', 'DelayMs', 'ms', 800, 0, 10000],
  ] as const)('%s.%s exposes unit, default and bounds to the number editor', (type, field, unit, value, min, max) => {
    expect(getFieldDescriptor(type, field)).toMatchObject({ type: 'number', unit, default: value, min, max });
  });

  it('selects a local direction with one handedness conversion and no length unit', () => {
    expect(getFieldDescriptor('Kicker', 'Direction')).toMatchObject({
      type: 'enum', enumMap: { Normal: 'Normal', Axis: 'Axis' }, default: 'Normal',
    });
    expect(getFieldDescriptor('Kicker', 'Axis')).toMatchObject({
      type: 'vector3', unityCoords: true, default: { x: 0, y: 0, z: 1 },
    });
    const field = odt.$defs.Kicker.properties.Axis;
    expect(field.visibleWhen).toEqual({ field: 'Direction', eq: 'Axis' });
    expect(field).not.toHaveProperty('unit');
    const kicker = new RVKicker(new Object3D());
    applySchema(kicker as unknown as Record<string, unknown>, RVKicker.schema,
      { Direction: 'Axis', Axis: { x: 3, y: 4, z: 0 } });
    kicker.reapplyConfig();
    expect(kicker.Direction).toBe('Axis');
    expect(kicker.Axis.toArray()).toEqual([-0.6, 0.8, 0]);
  });

  it('declares zone extents and center separately, with one spatial conversion', () => {
    // Vector units live in the ODT. Only scalar descriptors carry a numeric conversion suffix.
    expect(odt.$defs.ResetZone.properties.ZoneSize.unit).toBe('mm');
    expect(odt.$defs.ResetZone.properties.ZoneCenter.unit).toBe('mm');
    expect(getFieldDescriptor('ResetZone', 'ZoneSize')).toMatchObject({ type: 'vector3', sizeExtents: 'length-width-height', default: { x: 200, y: 60, z: 60 } });
    expect(getFieldDescriptor('ResetZone', 'ZoneCenter')).toMatchObject({ type: 'vector3', unityCoords: true, default: { x: 0, y: 0, z: 0 } });
    expect(getFieldDescriptor('ResetZone', 'ResetTarget')).toMatchObject({ type: 'componentRef', refTarget: 'node', default: null });
    const reset = new RVResetZone(new Object3D());
    applySchema(reset as unknown as Record<string, unknown>, RVResetZone.schema, { ZoneSize: { x: 200, y: 60, z: 40 }, ZoneCenter: { x: 10, y: 20, z: 30 } });
    reset.init(context());
    expect(reset.ZoneCenter.toArray()).toEqual([-10, 20, 30]);
    expect(reset.zoneSizeLocalMm.toArray()).toEqual([200, 40, 60]);
    reset.node.position.set(7, 8, 9); reset.node.rotation.y = Math.PI / 2;
    expect(reset.ZoneCenter.toArray()).toEqual([-10, 20, 30]);
    expect(reset.zoneSizeLocalMm.toArray()).toEqual([200, 40, 60]);
    expect(reset.ZoneSize).toEqual(new Vector3(200, 60, 40));
  });

  it.each([
    ['Kicker', 'HitSignal', 'PLCInputBool'], ['ResetZone', 'DrainedSignal', 'PLCInputBool'],
    ['ResetZone', 'ResetSignal', 'PLCOutputBool'], ['KeyBinding', 'Signal', 'PLCInputBool'],
  ])('%s.%s is a correctly directed standard slot', (type, field, signal) => {
    expect(getFieldDescriptor(type, field)).toMatchObject({ type: 'componentRef', signal, default: null });
    // Observational references have no slot authority and must not replace a slot.
    expect(getFieldDescriptor(type, field)?.refSignalTypes).toBeUndefined();
    expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component: type, field, kind: 'ref', bakeTarget: 'merge' });
  });

  it('keeps the reset pose node after bake and assigns physics/input categories', () => {
    expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component: 'ResetZone', field: 'ResetTarget', kind: 'ref', bakeTarget: 'merge' });
    expect(categoryOf('Kicker').category).toBe('physics');
    expect(categoryOf('ResetZone').category).toBe('physics');
    expect(categoryOf('KeyBinding').category).toBe('input');
  });

  it('offers an enum list with bounds and excludes every reserved shortcut code', () => {
    const keys = odt.$defs.KeyBinding.properties.Keys;
    expect(keys).toMatchObject({ type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, default: ['KeyZ', 'ArrowLeft'] });
    expect(getFieldDescriptor('KeyBinding', 'Keys')?.enumItems).toEqual({
      options: keys.items.enum, minItems: 1, maxItems: 3, uniqueItems: true,
    });
    expect(KEY_BINDING_CODES).toEqual(keys.items.enum);
    for (const code of ['KeyF', 'KeyR', 'Escape']) expect(KEY_BINDING_CODES).not.toContain(code);
    for (const code of ['KeyZ', 'KeyM', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', 'Space', 'ShiftLeft', 'ShiftRight']) expect(KEY_BINDING_CODES).toContain(code);
    expect(getFieldDescriptor('KeyBinding', 'Mode')).toMatchObject({ type: 'enum', default: 'Momentary', enumMap: { Momentary: 'Momentary', Toggle: 'Toggle' } });
  });
});

describe('physics interaction runtime hooks without MuJoCo (plan-2738 P2a)', () => {
  it('debounces hits, releases feedback on the next tick and resets debounce', () => {
    const store = new SignalStore(); store.register('Hit', 'Signals/Hit', false, 'PLCInputBool');
    const kicker = new RVKicker(new Object3D()); kicker.HitSignal = 'Signals/Hit'; kicker.init(context(store));
    expect(kicker.reportHit(100)).toBe(true); expect(store.get('Hit')).toBe(true);
    expect(kicker.reportHit(120)).toBe(false);
    kicker.clearHitPulse(); expect(store.get('Hit')).toBe(false);
    expect(kicker.reportHit(179)).toBe(false); expect(kicker.reportHit(180)).toBe(true);
    kicker.reset(); expect(store.get('Hit')).toBe(false); expect(kicker.reportHit(0)).toBe(true);
    kicker.Enabled = false; expect(kicker.reportHit(1000)).toBe(false);
    kicker.dispose(); expect(store.get('Hit')).toBe(false);
    expect(store.getWriterInventory()).toEqual([expect.objectContaining({ writerKind: 'component', writerId: expect.stringMatching(/^component:Kicker:/) })]);
  });

  it('publishes unwired hit feedback and suspends the contact hook on deactivation', () => {
    const kicker = new RVKicker(new Object3D()); kicker.init(context());
    const values: unknown[] = []; const source = slotFeedbackSource(kicker, 'HitSignal')!;
    const changed = () => { values.push(source.readFeedbackSlot('HitSignal')); }; source.addFeedbackListener(changed);
    expect(slotDeclared(kicker, 'HitSignal')).toBe('feedback');
    expect(kicker.reportHit(0)).toBe(true); kicker.clearHitPulse(); expect(values).toHaveLength(2);
    kicker.setSuspended(true); expect(kicker.reportHit(1000)).toBe(false);
    kicker.setSuspended(false); expect(kicker.reportHit(0)).toBe(true);
    source.removeFeedbackListener(changed);
  });

  it('reports a drain once, waits DelayMs and clears the feedback on reset/disposal', () => {
    const store = new SignalStore(); store.register('Drain', 'Signals/Drain', false, 'PLCInputBool');
    const reset = new RVResetZone(new Object3D()); reset.DrainedSignal = 'Signals/Drain'; reset.init(context(store));
    expect(reset.reportDrained(10)).toBe(true); expect(reset.reportDrained(20)).toBe(false);
    expect(store.get('Drain')).toBe(true); expect(reset.resetDue(809)).toBe(false); expect(reset.resetDue(810)).toBe(true);
    reset.reset(); expect(reset.drained).toBe(false); expect(store.get('Drain')).toBe(false);
    reset.Enabled = false; expect(reset.reportDrained(1000)).toBe(false);
    reset.Enabled = true; expect(reset.reportDrained(1000)).toBe(true); reset.dispose(); expect(store.get('Drain')).toBe(false);
  });

  it('control edges work wired and directly bound; initial and replayed levels never request reset', () => {
    const store = new SignalStore(); store.register('Reset', 'Signals/Reset', true, 'PLCOutputBool');
    const ctx = context(store), reset = new RVResetZone(new Object3D()); reset.ResetSignal = 'Signals/Reset'; reset.init(ctx);
    const controller = store.createWriter('test:controller', 'remote');
    expect(reset.consumeResetRequest()).toBe(false);
    ctx.reapply!.reapplyAll(); expect(reset.consumeResetRequest()).toBe(false);
    controller.set('Reset', false); controller.set('Reset', true);
    expect(reset.consumeResetRequest()).toBe(true); expect(reset.consumeResetRequest()).toBe(false);
    reset.ResetSignal = null; reset.reapplyConfig();
    expect(slotDeclared(reset, 'ResetSignal')).toBe('setter');
    slotCommand(reset, 'ResetSignal', true, { replay: true }); expect(reset.consumeResetRequest()).toBe(false);
    slotCommand(reset, 'ResetSignal', false); slotCommand(reset, 'ResetSignal', true); expect(reset.consumeResetRequest()).toBe(true);
    ctx.reapply!.reapplyAll(); expect(reset.consumeResetRequest()).toBe(false);
    reset.dispose(); expect(slotDeclared(reset, 'ResetSignal')).toBeNull();
  });
});

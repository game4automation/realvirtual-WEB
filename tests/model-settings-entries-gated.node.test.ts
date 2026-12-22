// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));

beforeEach(() => vi.resetModules());

async function fixture() {
  const registry = await import('../src/core/engine/rv-component-registry');
  const entries = await import('../src/core/hmi/model-settings/model-settings-entries');
  return { ...registry, ...entries };
}

describe('late model settings declarations (plan-2523 §9.6)', () => {
  it('keeps the entry order while hiding unknown environment and unreleased sharing and scene settings', async () => {
    const f = await fixture();
    expect(f.MODEL_SETTINGS_ENTRIES.map(entry => entry.order)).toEqual([1, 2, 2.5, 2.7, 3, 4, 4.5, 5, 6, 7, 8]);
    expect(f.visibleModelSettingsEntries().map(entry => entry.id))
      .toEqual(['simulation', 'start', 'controller', 'layout', 'operator-panels', 'collision', 'robot-home-pose']);
  });

  it('shows an environment registered after the entry module loaded, with schema-selected fields', async () => {
    const f = await fixture();
    const listener = vi.fn(), off = f.subscribeSchemaRegistration(listener);
    const epoch = f.getSchemaRegistrationEpoch();
    f.registerComponentSchema('WebEnvironment', { FixturePreset: { type: 'string', default: 'Workshop' } });
    expect(listener).toHaveBeenCalledOnce(); expect(f.getSchemaRegistrationEpoch()).toBeGreaterThan(epoch);
    const entry = f.visibleModelSettingsEntries().find(entry => entry.id === 'environment');
    expect(entry?.kind).toBe('component');
    if (entry?.kind === 'component') expect(f.entryFields(entry)).toEqual(['FixturePreset']);
    expect(f.isGroupedModelSettingsType('WebEnvironment')).toBe(true);
    off(); f.registerComponentSchema('GatingUnrelated', {}); expect(listener).toHaveBeenCalledOnce();
  });

  it('shows collision only after its first named field is registered, preserving field order', async () => {
    const f = await fixture();
    const schema = f.getRegisteredSchema('SceneSettings')!;
    const { collisionPairs: _collisionPairs, ...withoutSwitch } = schema;
    try {
      f.registerComponentSchema('SceneSettings', { ...withoutSwitch,
        UnrelatedNewField: { type: 'boolean', group: 'Collision' },
        collisionStartToleranceMm: { type: 'number', default: 0.5 },
        collisionStartToleranceDeg: { type: 'number', default: 0.1 } });
      expect(f.visibleModelSettingsEntries().some(entry => entry.id === 'collision')).toBe(false);
      expect(f.isGroupedModelSettingsType('SceneSettings')).toBe(true);
      expect(f.isGroupedModelSettingsType('SceneSettings_2')).toBe(true);
      f.registerComponentSchema('SceneSettings', { ...withoutSwitch,
        collisionPairs: { type: 'enum', enumMap: { Marked: 0, Automatic: 1 }, default: 'Marked' } });
      const entry = f.visibleModelSettingsEntries().find(entry => entry.id === 'collision');
      expect(entry?.kind).toBe('component');
      if (entry?.kind === 'component') {
        expect(f.entryFields(entry)).toEqual([
          'collisionPairs', 'collisionStartToleranceMm', 'collisionStartToleranceDeg',
        ]);
        expect(entry.fieldLabels).toEqual({ collisionPairs: 'Collision pairs',
          collisionStartToleranceMm: 'Start tolerance', collisionStartToleranceDeg: 'Start tolerance (angle)' });
      }
      expect(f.isGroupedModelSettingsType('SceneSettings')).toBe(true);
      f.registerComponentSchema('SceneSettings', { ...withoutSwitch });
      expect(f.visibleModelSettingsEntries().some(entry => entry.id === 'collision')).toBe(false);
      expect(f.isGroupedModelSettingsType('SceneSettings')).toBe(true);
    } finally {
      f.registerComponentSchema('SceneSettings', { ...schema });
    }
  });
});

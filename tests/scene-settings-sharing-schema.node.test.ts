// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import odt from '../schema/v1/rv-odt.json';
import ui from '../schema/v1/rv-odt.ui.json';
import gates from '../release-gates.json';
import { RECEIVER_MODES, SCENE_SETTINGS_PATCH_FIELDS, SCENE_SETTINGS_START_FIELDS } from '../src/core/engine/rv-scene-settings-fields';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SCENE_SETTINGS_PATCH_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { fieldWriteCommandOf } from '../src/core/engine/rv-component-registry';
import { visibleModelSettingsEntries } from '../src/core/hmi/model-settings/model-settings-entries';

afterEach(() => vi.unstubAllGlobals());

describe('SceneSettings Start / Sharing schema (plan-2563)', () => {
  it('copies exactly sixteen legacy fields with unchanged semantics and groups them under start', () => {
    expect(SCENE_SETTINGS_START_FIELDS).toHaveLength(16);
    const properties = odt.$defs.SceneSettings.properties as Record<string, Record<string, unknown>>;
    for (const [field, definition] of Object.entries(odt.$defs.WebStartLayout.properties)) {
      expect(properties[`Start${field}`]).toEqual({ ...definition, group: 'Start' });
      expect((ui as Record<string, unknown>)[`$defs/SceneSettings/properties/Start${field}`])
        .toMatchObject({ group: 'Start' });
    }
    expect(odt.$defs.WebStartLayout.deprecated).toBe(true);
    expect(odt.$defs.WebStartLayout.description).toContain('Deprecated: use SceneSettings Start* fields');
  });

  it('uses the receiver enum, no editor, none by default, and a beta gate', () => {
    expect(odt.$defs.SceneSettings.properties.ShareLockMode).toMatchObject({ type: 'string', default: 'none', enum: ['none', ...RECEIVER_MODES], group: 'Start' });
    expect(gates.gates['share.modeLock']).toMatchObject({ stage: 'beta', since: '2026-12-14', approvedBy: 'thomas' });
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']);
    expect(visibleModelSettingsEntries().some(entry => entry.id === 'sharing')).toBe(false);
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode', 'share.modeLock']);
    expect(visibleModelSettingsEntries().some(entry => entry.id === 'sharing')).toBe(true);
  });

  it('adds the receiver model and export locks as boolean sharing fields (F10/F11)', () => {
    const properties = odt.$defs.SceneSettings.properties as Record<string, Record<string, unknown>>;
    for (const field of ['ShareEditLocked', 'ShareExportLocked']) {
      expect(properties[field]).toMatchObject({ type: 'boolean', default: false, group: 'Start' });
      expect(SCENE_SETTINGS_PATCH_FIELDS).toContain(field);
    }
    expect(String(properties.ShareExportLocked.description)).toContain('not copy protection');
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode', 'share.modeLock']);
    expect(visibleModelSettingsEntries().find(entry => entry.id === 'sharing'))
      .toMatchObject({ fields: ['ShareLockMode', 'ShareEditLocked', 'ShareExportLocked'] });
  });

  it('declares one macro-recordable command for the generic MCP door and every owned field', () => {
    const registry = new CommandRegistry(); ensureSceneSettingsCommandsRegistered(registry);
    expect(registry.get(SCENE_SETTINGS_PATCH_COMMAND)).toMatchObject({ argsSchema: { fields: 'object' },
      readOnly: false, macro: true, toolClass: 'edit', scope: 'none' });
    for (const field of SCENE_SETTINGS_PATCH_FIELDS) expect(fieldWriteCommandOf('SceneSettings', field)).toBe(SCENE_SETTINGS_PATCH_COMMAND);
    expect(fieldWriteCommandOf('SceneSettings', 'fixedTimeStepHz')).toBe('scene.setFixedTimeStepHz');
    expect(fieldWriteCommandOf('SceneSettings', 'physicsEnabled')).toBe('scene.setPhysicsEnabled');
    expect(fieldWriteCommandOf('SceneSettings', 'collisionPairs')).toBe('scene.setCollisionPairs');
  });
});

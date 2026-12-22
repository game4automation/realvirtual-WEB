// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import type { PluginContext } from '../src/core/rv-plugin-context';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { captureWebStartLayout } from '../src/core/engine/rv-web-start-layout-capture';
import { MODEL_SETTINGS_ENTRIES, startSettingsEntry, type ComponentSettingsEntry } from '../src/core/hmi/model-settings/model-settings-entries';
import { startCoexistenceFixture, startComponents } from './helpers/start-layout-coexistence-fixture';

const entry = MODEL_SETTINGS_ENTRIES.find(e => e.id === 'start') as ComponentSettingsEntry;

describe('one source for Apply, Capture and inspector (plan-2563 R2-4)', () => {
  it('uses SceneSettings everywhere with both blocks, preserving all unselected raw values during camera capture', async () => {
    const legacy = { Enabled: true, Mode: 'des', SpeedFactor: 4, Groups: [{ Group: 'Legacy', Visible: false }] };
    const settings = { StartEnabled: true, StartMode: 'hmi', StartSimState: 'pause', StartSpeedFactor: 2,
      StartGroups: [{ Group: 'Main', Visible: true }], StartPanels: [], StartRenderMode: 'keep', ShareLockMode: 'planner' };
    const f = await startCoexistenceFixture({ WebStartLayout: legacy, SceneSettings: settings });
    const calls: { id: string; args: unknown }[] = [];
    const context = { documentRoot: () => f.root, documentOpenId: 1, nodes: f.viewer.registry,
      executeLayoutCommand: async (id: string, args: unknown) => { calls.push({ id, args }); return { ok: true, value: id === 'workspace.setMode' ? { mode: 'hmi' } : {} }; },
    } as unknown as PluginContext;
    const report = await applyWebStartLayout({ viewer: context, openId: 1 });
    expect(report.skipped).toEqual([]);
    expect(calls).toContainEqual({ id: 'workspace.setMode', args: { mode: 'hmi' } });
    expect(calls.some(c => c.id === 'workspace.setMode' && (c.args as { mode: string }).mode === 'des')).toBe(false);
    expect(startSettingsEntry(entry, f.root.userData.realvirtual).type).toBe('SceneSettings');
    const snapshot = await captureWebStartLayout({ viewer: f.viewer, context: { viewer: f.viewer, origin: 'ui', doc: null, selection: [], mode: 'hmi', handle: null }, parts: ['camera'] });
    expect(snapshot.Mode).toBe('hmi'); expect(snapshot.Groups).toEqual(settings.StartGroups);
    expect(await f.command('layout.capture', { parts: ['camera'] })).toMatchObject({ ok: true });
    expect(f.store.document.opCount).toBe(1);
    expect(f.root.userData.realvirtual.SceneSettings).toMatchObject(settings);
    expect(f.root.userData.realvirtual.SceneSettings.StartUseCamera).toBe(true);
    expect(f.root.userData.realvirtual.SceneSettings).not.toHaveProperty('StartOverlays');
    expect(f.root.userData.realvirtual.WebStartLayout).toEqual(legacy);
    expect(startComponents(await f.bake()).SceneSettings).toMatchObject(settings);
    await f.store.document.undo();
    expect(f.root.userData.realvirtual.SceneSettings).toEqual(settings);
  });

  it('honours explicit disabled SceneSettings rather than applying legacy values, and shows legacy only when active', async () => {
    const f = await startCoexistenceFixture({ WebStartLayout: { Enabled: true, Mode: 'des' }, SceneSettings: { StartEnabled: false } });
    let calls = 0;
    const context = { documentRoot: () => f.root, documentOpenId: 1, executeLayoutCommand: async () => { calls++; } } as unknown as PluginContext;
    expect(await applyWebStartLayout({ viewer: context, openId: 1 })).toEqual({ applied: [], skipped: [] });
    expect(calls).toBe(0);
    expect(startSettingsEntry(entry, f.root.userData.realvirtual).type).toBe('SceneSettings');
    expect(startSettingsEntry(entry, { WebStartLayout: { Enabled: false } }).type).toBe('WebStartLayout');
  });
});

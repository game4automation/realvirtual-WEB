// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import { resolveStartLayout } from '../src/core/engine/rv-start-layout-source';
import { parseWebStartLayout } from '../src/core/engine/rv-web-start-layout';
import { startCoexistenceFixture, startComponents } from './helpers/start-layout-coexistence-fixture';
import { reloadStartSettings } from './helpers/scene-settings-start-fixture';

describe('whole-block start-layout coexistence (plan-2563)', () => {
  it('leaves a legacy block byte-identical through save/reload and never authors SceneSettings start fields', async () => {
    const legacy = { Enabled: true, Mode: 'commissioning', Panels: [], Future: { retain: [1, 2] } };
    const f = await startCoexistenceFixture({ WebStartLayout: legacy, SceneSettings: { gridSizeMm: 250 } });
    const before = JSON.stringify(f.root.userData.realvirtual.WebStartLayout);
    expect(resolveStartLayout(f.root)).toEqual({ source: 'legacy', raw: legacy });
    const saved = await f.bake();
    expect(JSON.stringify(startComponents(saved).WebStartLayout)).toBe(before);
    const reloaded = await reloadStartSettings(saved);
    expect(JSON.stringify(reloaded.root.userData.realvirtual.WebStartLayout)).toBe(before);
    expect(resolveStartLayout(reloaded.root)).toEqual({ source: 'legacy', raw: legacy });
    expect(startComponents(saved).SceneSettings).not.toHaveProperty('StartEnabled');
  });

  it.each([true, false])('StartEnabled=%s chooses the entire SceneSettings block without legacy fallback', enabled => {
    const root = new Group();
    root.userData.realvirtual = { WebStartLayout: { Enabled: true, Mode: 'des', SpeedFactor: 4, Panels: [{ Kind: 'legacy' }] },
      SceneSettings: { StartEnabled: enabled, StartMode: 'hmi', ShareLockMode: 'planner' } };
    const resolved = resolveStartLayout(root);
    expect(resolved).toEqual({ source: 'sceneSettings', raw: { Enabled: enabled, Mode: 'hmi' } });
    const parsed = parseWebStartLayout(resolved.raw).config;
    expect(parsed.SpeedFactor).toBe(parseWebStartLayout({}).config.SpeedFactor);
    expect(parsed.Panels).toEqual([]);
  });

  it('authors a new start block only in SceneSettings as one step and undoes field absence', async () => {
    const f = await startCoexistenceFixture({});
    expect(await f.command('sceneSettings.patch', { fields: { StartMode: 'hmi' } })).toMatchObject({ ok: true });
    expect(f.store.document.opCount).toBe(1);
    expect(resolveStartLayout(f.root)).toEqual({ source: 'sceneSettings', raw: { Enabled: true, Mode: 'hmi' } });
    expect(startComponents(await f.bake())).not.toHaveProperty('WebStartLayout');
    await f.store.document.undo();
    expect(resolveStartLayout(f.root).source).toBe('none');
  });
});

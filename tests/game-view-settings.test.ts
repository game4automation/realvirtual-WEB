// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sceneSettingsStartFixture, reloadStartSettings } from './helpers/scene-settings-start-fixture';
import { filterPlacementSceneSettings } from '../src/core/engine/rv-scene-settings-fields';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { resolveStartLayoutComponents } from '../src/core/engine/rv-start-layout-source';
import {
  __reloadSoundSettingsForTest, getSoundSettings, setDocumentSound, setSoundEnabled, setSoundVolume,
  SOUND_ENABLED_KEY, SOUND_VOLUME_KEY,
} from '../src/core/hmi/sound-settings-store';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(SOUND_ENABLED_KEY);
  localStorage.removeItem(SOUND_VOLUME_KEY);
  __reloadSoundSettingsForTest();
});

const fields = { ViewerUi: 'Never', StartSound: 'On' };
describe('document presentation', () => {
  it.each(['ui', 'mcp'] as const)('first %s patch preserves legacy layout and uses one undo step', async origin => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const legacy = { Enabled: true, Mode: 'hmi' };
    const f = await sceneSettingsStartFixture({ WebStartLayout: legacy });
    const ensure = vi.spyOn(f.viewer.features, 'ensure');
    expect(await f.patch({ ...fields, StartSound: 'invalid' }, origin)).toMatchObject({ ok: false });
    expect(ensure).not.toHaveBeenCalled();
    expect(await f.patch(fields, origin)).toMatchObject({ ok: true, value: { message: expect.stringMatching(/immediate/i) } });
    expect(ensure).toHaveBeenCalledWith('game-view', 'component:SceneSettings');
    expect(f.store.document.opCount).toBe(1);
    expect(f.settings()).toEqual(fields);
    expect(resolveStartLayoutComponents(f.viewer.currentModelRoot!.userData.realvirtual).source).toBe('legacy');
    await f.store.document.undo();
    expect(f.settings()).toBeNull();
    await f.store.document.redo();
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(await f.patch({ ViewerUi: 'Always', StartMode: 'hmi' }, origin)).toMatchObject({ ok: false });
    expect(await f.patch({ StartSound: 'Muted' }, origin)).toMatchObject({ ok: false });
    const reopened = (await reloadStartSettings(await f.bake())).root;
    expect(getSceneSettings(reopened)).toMatchObject(fields);
    expect(getSceneSettings(reopened)).not.toHaveProperty('StartEnabled');
    expect(reopened.userData.realvirtual.WebStartLayout).toEqual(legacy);
  });

  it.each(['ui', 'mcp'] as const)('reports mixed timing in one %s operation', async origin => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const f = await sceneSettingsStartFixture();
    const result = await f.patch({ ...fields, StartSpeedFactor: 2 }, origin);
    expect(result).toMatchObject({ ok: true, value: {
      message: expect.stringMatching(/ViewerUi, StartSound.*immediately.*next time/i),
    } });
    expect(f.settings()).toMatchObject({ ...fields, StartSpeedFactor: 2, StartEnabled: true });
    expect(f.store.document.opCount).toBe(1);
    await f.store.document.undo();
    expect(f.settings()).toBeNull();
  });

  it('strips presentation only on placed copies', () => {
    const placed = { SceneSettings: { ...fields, gridSizeMm: 250 } };
    expect(filterPlacementSceneSettings(placed)).toBe(true);
    expect(placed.SceneSettings).toEqual({ gridSizeMm: 250 });
  });
});

describe('sound preference', () => {
  for (const preference of [undefined, true, false]) {
    it.each([true, false])(`choice ${preference} before document %s before muted`, start => {
      if (preference !== undefined) localStorage.setItem(SOUND_ENABLED_KEY, String(preference));
      __reloadSoundSettingsForTest();
      setDocumentSound(start);
      expect(getSoundSettings().enabled).toBe(preference ?? start);
      setSoundVolume(0.35);
      expect(localStorage.getItem(SOUND_VOLUME_KEY)).toBe('0.35');
      expect(localStorage.getItem(SOUND_ENABLED_KEY)).toBe(preference === undefined ? null : String(preference));
      setDocumentSound(undefined);
      expect(getSoundSettings().enabled).toBe(preference ?? false);
    });
  }
  it('remembers an explicit choice equal to the current document value', () => {
    setDocumentSound(true);
    setSoundEnabled(true);
    setDocumentSound(false);
    expect(localStorage.getItem(SOUND_ENABLED_KEY)).toBe('true');
    expect(getSoundSettings().enabled).toBe(true);
  });
});

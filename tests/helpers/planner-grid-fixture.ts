// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { onTestFinished, vi } from 'vitest';
import { LayoutPlannerPlugin } from '../../src/plugins/layout-planner';
import { LayoutStore } from '../../src/plugins/layout-planner/rv-layout-store';
import { ensurePlannerCommandsRegistered } from '../../src/plugins/layout-planner/planner-commands';
import { ensureDefaultSceneExtras, parseGlbChunks, rebuildGlbWithJson } from '../../src/core/persistence/rv-glb-chunks';
import { getSceneSettings } from '../../src/core/engine/rv-asset-reference';
import { setStoredSignalMappingConverter } from '../../src/core/engine/rv-signal-mapping-address';
import type { LoadResult } from '../../src/core/engine/rv-scene-loader';
import { scenePhysicsFixture } from './scene-physics-fixture';
import { modeManagerDouble } from '../fixtures/mode-manager-double';

/** Real document, bake/reload, LayoutStore and production grid/snap setter; no WebGL. */
export async function plannerGridFixture(initial?: number) {
  const storage = new Map(Object.keys(localStorage).map(key => [key, localStorage.getItem(key)!]));
  localStorage.clear();
  onTestFinished(() => {
    localStorage.clear();
    for (const [key, value] of storage) localStorage.setItem(key, value);
  });
  const f = await scenePhysicsFixture();
  if (initial !== undefined) {
    const chunks = parseGlbChunks(f.bytes);
    const extras = ensureDefaultSceneExtras(chunks.json);
    ((extras.realvirtual ??= {}) as Record<string, unknown>).SceneSettings = { gridSizeMm: initial };
    await f.handback(rebuildGlbWithJson(chunks));
  }
  const store = new LayoutStore();
  store.setGridEnabled(true);
  onTestFinished(() => store.dispose());
  const setTranslationSnap = vi.fn();
  const host = {
    store, _viewer: null, _gridHelper: null,
    _transformControls: { setTranslationSnap },
    setGridSize: LayoutPlannerPlugin.prototype.setGridSize,
    _attachToViewer: vi.fn(), _installLayoutTransformListener: vi.fn(), _installLayoutDeleteListener: vi.fn(),
    _installNestedContentListener: vi.fn(), _installSplatSceneStoreListener: vi.fn(), _installLiveQualifiedWatch: vi.fn(),
    _plannerEntryPause: { pauseIfPlanner: vi.fn() },
  } as unknown as LayoutPlannerPlugin;
  const modes = modeManagerDouble({ activeMode: 'planner' });
  Object.assign(f.viewer, { modes, documentOpenId: 1 });
  vi.spyOn(f.viewer, 'getPlugin').mockImplementation(id => id === 'layout-planner' ? host as never : undefined);
  ensurePlannerCommandsRegistered(f.registry);
  await f.registry.preload(['planner.setGridSize']);
  const loaded = (result: LoadResult = f.viewer.lastLoadResult!) => {
    LayoutPlannerPlugin.prototype.onModelLoaded.call(host, result, f.viewer);
  };
  loaded();
  onTestFinished(() => setStoredSignalMappingConverter(null));
  return {
    ...f, layout: store, host, modes, setTranslationSnap, loaded,
    gridValue: () => getSceneSettings(f.viewer.currentModelRoot!)?.gridSizeMm,
    executeGrid: (value: number, origin: 'ui' | 'mcp' = 'ui') =>
      f.registry.execute('planner.setGridSize', { value }, { viewer: f.viewer, origin }),
  };
}

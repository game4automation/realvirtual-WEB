// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { plannerGridFixture } from './helpers/planner-grid-fixture';
import { physicsBlock, reloadPhysics } from './helpers/scene-physics-fixture';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';

afterEach(() => vi.restoreAllMocks());

/** Option A replaces the old non-persistence characterization with its regression. */
describe('planner grid persistence after plan-2523 Phase 2b', () => {
  it.each([undefined, 750])('command persists and undoes an authored grid (loaded: %s)', async initial => {
    const f = await plannerGridFixture(initial);
    // Explicitly retain the pre-existing 500 save default for untouched old files.
    expect(physicsBlock(await f.bake())?.gridSizeMm).toBe(initial ?? 500);
    expect(await f.executeGrid(250)).toMatchObject({ ok: true });
    expect(f.layout.gridSizeMm).toBe(250);
    expect(f.setTranslationSnap).toHaveBeenLastCalledWith(0.25);
    expect(localStorage.getItem('rv-layout-grid-size')).toBe('250');
    expect(f.gridValue()).toBe(250);
    expect(f.store.document.opCount).toBe(1);
    expect(f.store.document.dirty).toBe(true);
    expect(f.store.document.core.canUndo).toBe(true);
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.gridSizeMm).toBe(250);
    await f.store.document.undo();
    expect(f.gridValue()).toBe(initial);
    const undone = await f.bake();
    expect(physicsBlock(undone)?.gridSizeMm).toBe(initial);
    expect(getSceneSettings((await reloadPhysics(undone)).root)?.gridSizeMm).toBe(initial);
    if (initial === undefined) expect(physicsBlock(undone)).not.toHaveProperty('gridSizeMm');
  });

  it.each([undefined, 750])('loading uses only an explicit model grid (%s)', async initial => {
    const f = await plannerGridFixture(initial);
    f.host.setGridSize(123);
    f.loaded();
    expect(f.layout.gridSizeMm).toBe(initial ?? 123);
    expect(f.setTranslationSnap).toHaveBeenLastCalledWith((initial ?? 123) / 1000);
    expect(f.store.document.opCount).toBe(0);
    expect(f.store.document.dirty).toBe(false);
  });
});

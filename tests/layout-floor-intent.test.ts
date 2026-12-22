// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The planner's authoring floor (`_layoutFloor`, a solid 30 m square) must not
 * be switched on by a placement restore.
 *
 * It sits just under the viewer's checker disc. Where the disc fades out, the
 * grey square shows through and ends in a hard straight horizon line (Thomas,
 * 2026-11-29: "Hintergrund, der nicht verlaeuft"). `applyPlacements` used to
 * turn it on for every scene with placements and relied on `loadScene` to turn
 * it off again afterwards — which never happened when the restore threw, was
 * superseded by a newer load, or waited (e.g. for generator consent).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { setupPlanner, internals, flush } from './_layout-planner-async-harness';
import type { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import type { PlacedComponent } from '../src/plugins/layout-planner/rv-layout-store';

const URL_OK = 'https://rv-test.invalid/layout-floor.glb';

function record(id: string, catalogId = 'cat:layout-floor'): PlacedComponent {
  return {
    id,
    catalogId,
    glbUrl: URL_OK,
    label: 'Belt',
    position: [1, 0, 2],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  };
}

function floorVisible(plugin: LayoutPlannerPlugin): boolean {
  return (internals(plugin) as unknown as { _layoutFloor: { visible: boolean } })._layoutFloor.visible;
}

describe('authoring floor tracks intent, not placement count', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(new Blob([new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0])]), {
        status: 200,
        headers: { 'Content-Type': 'model/gltf-binary' },
      }),
    ) as ReturnType<typeof vi.spyOn>;
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('stays hidden while a restore with placements is still running', async () => {
    const { plugin } = setupPlanner();
    const pending = plugin.applyPlacements({ placements: [record('lf-1')], catalogUrls: [], gridSizeMm: 100 });
    // The restore is in flight (a newer load may supersede it, or it may wait for consent).
    expect(floorVisible(plugin)).toBe(false);
    await pending;
    await flush();
    expect(floorVisible(plugin)).toBe(false);
  });

  it('stays hidden after a restore whose placement cannot be resolved', async () => {
    const { plugin } = setupPlanner();
    await internals(plugin)._catalogsLoaded;
    await plugin.applyPlacements({
      placements: [{ ...record('lf-2', 'cat:unknown'), glbUrl: '' }],
      catalogUrls: [],
      gridSizeMm: 100,
    });
    await flush();
    expect(floorVisible(plugin)).toBe(false);
  });
});

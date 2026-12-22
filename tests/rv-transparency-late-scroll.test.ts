// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import type { MeshStandardMaterial } from 'three';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { materials, printedMaterial, transparencyFixture } from './helpers/transparency-fixture';

describe('Transparency before a late scroller', () => {
  it.each(['None', 'Z'])('does not compound opacity when the drive resolves late (static axis %s)', async (axis) => {
    const material = printedMaterial(); material.opacity = 0.8;
    const h = await transparencyFixture({ material });
    h.set(true);
    const old = materials(h.panel)[0];
    const scroller = h.scroll({ drive: null, StaticFaceAxis: axis });
    expect(scroller.active).toBe(false);
    scroller.drive = h.drive; scroller.reapplyConfig('drive');
    expect(scroller.active).toBe(true);
    const scrolling = h.panel.material;
    const groups = h.panel.geometry.groups;
    h.manager.update();
    for (const m of materials(h.panel)) {
      expect(m).not.toBe(old); expect(m.opacity).toBeCloseTo(0.8 * 0.35);
    }
    expect(h.panel.geometry.groups).toBe(groups);
    if (axis === 'Z') expect(materials(h.panel)).toHaveLength(2);
    h.drive.currentPosition = 40; h.scrollManager.update();
    const slots = materials(h.panel) as MeshStandardMaterial[];
    expect(slots[0].map!.offset.x).toBeCloseTo(0.4);
    if (axis === 'Z') expect(slots[1].map!.offset.x).toBe(0);
    const { json } = parseGlbChunks(await exportAssetGlb(h.template));
    const saved = json.materials as Array<{ alphaMode?: string; pbrMetallicRoughness?: { baseColorFactor?: number[] } }>;
    for (const m of saved) {
      expect(m.alphaMode ?? 'OPAQUE').toBe('OPAQUE');
      expect(m.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1).toBeCloseTo(0.8);
    }
    h.set(false); expect(h.panel.material).toBe(scrolling);
    scroller.dispose(); expect(h.panel.material).toBe(h.original); h.dispose();
  });

  it.each([false, true])('cleans up in either disposal order (transparency first: %s)', async (first) => {
    const h = await transparencyFixture({ material: printedMaterial() }); h.set(true);
    const scroller = h.scroll(); h.manager.update();
    if (first) { h.component.dispose(); scroller.dispose(); }
    else { scroller.dispose(); h.component.dispose(); }
    expect(h.panel.material).toBe(h.original); expect(h.manager.size).toBe(0);
    h.dispose();
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import type { MeshStandardMaterial } from 'three';
import { materials, printedMaterial, transparencyFixture } from './helpers/transparency-fixture';

describe('Transparency with DriveTextureScrolling', () => {
  it('shares the live scrolling texture and restores the scroller material on FALSE', async () => {
    const h = await transparencyFixture({ material: printedMaterial(), ready: false });
    const scroller = h.scroll();
    const scrolling = h.panel.material;
    const map = (materials(h.panel)[0] as MeshStandardMaterial).map!;
    h.component.onSceneReady(h.ctx);
    h.set(true);
    expect((materials(h.panel)[0] as MeshStandardMaterial).map).toBe(map);
    h.drive.currentPosition = 25; h.scrollManager.update();
    expect(map.offset.x).toBeCloseTo(0.25);
    expect(materials(h.panel)[0].opacity).toBeCloseTo(0.35);
    h.set(false);
    expect(h.panel.material).toBe(scrolling);
    scroller.dispose();
    expect(h.panel.material).toBe(h.original);
    h.dispose();
  });

  it('corrects scroller reconfiguration within one visual frame and restores the new base', async () => {
    const h = await transparencyFixture({ material: printedMaterial(), ready: false });
    const scroller = h.scroll();
    h.component.onSceneReady(h.ctx); h.set(true);
    scroller.zoom = { x: 2, y: 1 }; scroller.reapplyConfig('zoom');
    const replacement = h.panel.material;
    expect(materials(h.panel)[0].transparent).toBe(false);
    expect(h.manager.update()).toBe(true);
    expect(materials(h.panel)[0]).toMatchObject({ opacity: 0.35, transparent: true });
    expect((materials(h.panel)[0] as MeshStandardMaterial).map!.repeat.x).toBe(2);
    h.set(false);
    expect(h.panel.material).toBe(replacement);
    scroller.dispose(); h.dispose();
  });
});

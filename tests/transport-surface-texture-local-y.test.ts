// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A belt that runs along local Y only (CAD frames, e.g. the Festo cell) scrolls its texture
 * in U. Unity's formula takes the X / Z components only, so such a belt stood still.
 */

import { describe, expect, it } from 'vitest';
import { BoxGeometry, DataTexture, Mesh, MeshStandardMaterial, Vector3, type Texture } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import type { RVDrive } from '../src/core/engine/rv-drive';

function belt(dir: Vector3, material = new MeshStandardMaterial({ map: new DataTexture(new Uint8Array(4), 1, 1) }), base = 0): { mesh: Mesh; surface: RVTransportSurface } {
  const mesh = new Mesh(new BoxGeometry(0.05, 0.8, 0.1), material);
  mesh.name = 'Belt';
  const surface = new RVTransportSurface(mesh, AABB.fromHalfSize(mesh, new Vector3(0.025, 0.4, 0.05)));
  surface.TransportDirection.copy(dir);
  // What the loader's beforeSchema stamps from the GLB extras (Unity coordinates).
  surface.rawLocalDir = { x: dir.x, y: dir.y, z: dir.z };
  surface.AnimateSurface = true;
  surface.TextureScale = 20;
  surface.TextureOffsetU = base;
  surface.reapplyConfig();
  surface.initTransport();
  surface.drive = { currentSpeed: 100, name: 'd' } as unknown as RVDrive;
  return { mesh, surface };
}

describe('TransportSurface texture scroll along local Y', () => {
  it.each([false, true])('shared material: opposite belts keep their own maps, bases and lifetime (reverse init: %s)', (reverse) => {
    const material = new MeshStandardMaterial({ map: new DataTexture(new Uint8Array(4), 1, 1) });
    material.map!.offset.y = 0.2;
    const authored = material.map!;
    let authoredDisposals = 0;
    material.addEventListener('dispose', () => { authoredDisposals++; });
    authored.addEventListener('dispose', () => { authoredDisposals++; });
    const signs = reverse ? [-1, 1] : [1, -1];
    const belts = signs.map((sign) => belt(new Vector3(0, sign, 0), material, sign * 0.05));
    const maps = belts.map(({ surface }) => (surface as unknown as { _texMaps: Texture[] })._texMaps[0]);
    expect(belts[0].mesh.material).not.toBe(belts[1].mesh.material);
    expect(maps[0]).not.toBe(maps[1]);
    for (let tick = 0; tick < 10; tick++) for (const b of belts) b.surface.updateTextureAnimation(0.01);
    for (let i = 0; i < belts.length; i++) {
      expect((belts[i].mesh.material as MeshStandardMaterial).map).toBe(maps[i]);
      expect(maps[i].offset.x * signs[i]).toBeGreaterThan(0);
      expect(maps[i].offset.x).toBeCloseTo(signs[i] * 0.25, 6);
      belts[i].surface.reset();
      expect(maps[i].offset.toArray()).toEqual([signs[i] * 0.05, 0.2]);
    }
    let disposedMaps = 0;
    maps[0].addEventListener('dispose', () => { disposedMaps++; });
    maps[1].addEventListener('dispose', () => { disposedMaps++; });
    // Dispose the owner of the private material first, then keep the first scrolling.
    let disposedCopies = 0;
    (belts[1].mesh.material as MeshStandardMaterial).addEventListener('dispose', () => { disposedCopies++; });
    belts[1].surface.dispose();
    belts[1].surface.dispose();
    expect(disposedMaps).toBe(1);
    expect(disposedCopies).toBe(1);
    belts[0].surface.updateTextureAnimation(0.01);
    expect((belts[0].mesh.material as MeshStandardMaterial).map).toBe(maps[0]);
    expect(maps[0].offset.x).toBeCloseTo(signs[0] * 0.07, 6);
    belts[0].surface.dispose();
    expect(disposedMaps).toBe(2);
    expect(authoredDisposals).toBe(0);
    expect(material.map).toBe(authored);
  });

  it('scrolls U by TextureScale x speed for a belt along local Y', () => {
    const { mesh, surface } = belt(new Vector3(0, 1, 0));
    surface.updateTextureAnimation(0.01);
    const map = (mesh.material as MeshStandardMaterial).map!;
    // 20 UV/m x 0.1 m/s x 0.01 s
    expect(map.offset.x).toBeCloseTo(0.02, 6);
    expect(map.offset.y).toBeCloseTo(0, 6);
  });

  it('a belt along local X still scrolls U as before (Unity formula)', () => {
    const { mesh, surface } = belt(new Vector3(1, 0, 0));
    surface.updateTextureAnimation(0.01);
    expect(Math.abs((mesh.material as MeshStandardMaterial).map!.offset.x)).toBeCloseTo(0.02, 6);
  });
});

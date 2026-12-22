// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2279 Phase 1 — the texture scroll of a TransportSurface with an explicit
 * axis, tiling, a base offset, a material filter and still faces:
 *
 *  - `TextureScrollAxis` U / V takes the whole movement on that axis;
 *  - `TextureTilingU/V` multiply the authored repeat, `TextureOffsetU/V` add to the
 *    authored offset, and a reset returns to that base (never to (0, 0), which would
 *    wipe an authored KHR_texture_transform offset);
 *  - `ScrollMaterialName` scrolls only slots with that material name;
 *  - `StaticFaceAxis` keeps the faces parallel to that axis (the end faces of a
 *    roll) on the original, unscrolled material.
 */

import { describe, expect, it } from 'vitest';
import { BoxGeometry, DataTexture, Group, Mesh, MeshStandardMaterial, Vector3, type Material } from 'three';
import { AABB } from '../src/core/engine/rv-aabb';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import type { RVDrive } from '../src/core/engine/rv-drive';
import {
  cloneScrollableMaps, disposeScrollableMaps, prepareScrollTargets, resetMapOffsets, scrollMaps, splitStaticFaces, freezeScrolledMaterials,
  RV_SCROLLED_KEY,
} from '../src/core/engine/rv-texture-scroll';

function texMat(name: string): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ map: new DataTexture(new Uint8Array(4), 1, 1) });
  m.name = name;
  return m;
}

type SurfaceConfig = Partial<Pick<RVTransportSurface,
  'TextureScrollAxis' | 'TextureTilingU' | 'TextureTilingV' | 'TextureOffsetU' | 'TextureOffsetV'
  | 'ScrollMaterialName' | 'StaticFaceAxis'>>;

/** A belt mesh (1 m cube) running along local Z (Unity coords), 100 mm/s, TextureScale 10. */
function belt(cfg: SurfaceConfig, material: Material | Material[] = texMat('Print')): { mesh: Mesh; surface: RVTransportSurface } {
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), material);
  mesh.name = 'Foil';
  const surface = new RVTransportSurface(mesh, AABB.fromHalfSize(mesh, new Vector3(0.5, 0.5, 0.5)));
  surface.TransportDirection.set(0, 0, 1);
  surface.rawLocalDir = { x: 0, y: 0, z: 1 };
  surface.AnimateSurface = true;
  surface.TextureScale = 10;
  Object.assign(surface, cfg);
  surface.reapplyConfig();
  surface.initTransport();
  surface.drive = { currentSpeed: 100, name: 'd' } as unknown as RVDrive;
  return { mesh, surface };
}

const mapOf = (m: Material): DataTexture => (m as MeshStandardMaterial).map as DataTexture;

describe('plan-2279 texture scroll — axis', () => {
  it('Auto keeps today\'s behaviour: transport along Z scrolls V', () => {
    const { mesh, surface } = belt({});
    surface.updateTextureAnimation(0.1);
    // 10 UV/m x 0.1 m/s x 0.1 s
    expect(mapOf(mesh.material as Material).offset.y).toBeCloseTo(0.1, 6);
    expect(mapOf(mesh.material as Material).offset.x).toBeCloseTo(0, 6);
  });

  it('an explicit U axis takes the whole movement on U', () => {
    const { mesh, surface } = belt({ TextureScrollAxis: 'U' });
    surface.updateTextureAnimation(0.1);
    expect(mapOf(mesh.material as Material).offset.x).toBeCloseTo(0.1, 6);
    expect(mapOf(mesh.material as Material).offset.y).toBeCloseTo(0, 6);
  });

  it('an explicit V axis keeps the sign of the transport direction', () => {
    const { mesh, surface } = belt({ TextureScrollAxis: 'V' });
    surface.rawLocalDir = { x: 0, y: 0, z: -1 };
    surface.initTransport();
    surface.updateTextureAnimation(0.1);
    expect(mapOf(mesh.material as Material).offset.y).toBeLessThan(0);
  });
});

describe('plan-2279 texture scroll — tiling and base offset', () => {
  it('tiling multiplies the authored repeat, the offset adds to the authored offset', () => {
    const mat = texMat('Print');
    mat.map!.offset.set(-0.75, 0);
    const { mesh } = belt({ TextureTilingU: 1, TextureTilingV: 1.25, TextureOffsetV: 0.1 }, mat);
    const map = mapOf(mesh.material as Material);
    expect(map.repeat.x).toBeCloseTo(1, 6);
    expect(map.repeat.y).toBeCloseTo(1.25, 6);
    expect(map.offset.x).toBeCloseTo(-0.75, 6);
    expect(map.offset.y).toBeCloseTo(0.1, 6);
  });

  it('a reset returns to the base offset, not to (0, 0)', () => {
    const mat = texMat('Print');
    mat.map!.offset.set(-0.75, 0.2);
    const { mesh, surface } = belt({}, mat);
    surface.updateTextureAnimation(0.5);
    surface.reset();
    const map = mapOf(mesh.material as Material);
    expect(map.offset.x).toBeCloseTo(-0.75, 6);
    expect(map.offset.y).toBeCloseTo(0.2, 6);
  });

  it('an unstamped map still resets to (0, 0)', () => {
    const tex = new DataTexture(new Uint8Array(4), 1, 1);
    tex.offset.set(0.4, 0.4);
    resetMapOffsets([tex]);
    expect(tex.offset.x).toBe(0);
    expect(tex.offset.y).toBe(0);
  });
});

describe('plan-2279 texture scroll — material filter', () => {
  it.each([false, true])('one owner reuses one material and map after a foreign owner (array slots: %s)', (array) => {
    const shared = texMat('Print');
    const side = texMat('Side');
    const foreign = new Mesh(new BoxGeometry(), shared);
    const foreignMaps = cloneScrollableMaps(foreign);
    scrollMaps(foreignMaps, 0.4, 0);
    const root = new Group();
    const slots = array ? [side, shared, shared] : shared;
    const a = new Mesh(new BoxGeometry(), slots);
    const b = new Mesh(new BoxGeometry(), slots);
    root.add(a, b);
    const maps = cloneScrollableMaps(root, { materialFilter: (m) => m.name === 'Print' });
    expect(maps).toHaveLength(1);
    const mat = array ? (a.material as Material[])[1] : a.material as Material;
    expect(mat).not.toBe(shared);
    expect(array ? (b.material as Material[])[1] : b.material).toBe(mat);
    if (array) {
      expect((a.material as Material[])[0]).toBe(side);
      expect((a.material as Material[])[2]).toBe(mat);
      expect((slots as Material[])[1]).toBe(shared);
    }
    scrollMaps(maps, -0.2, 0);
    expect(mapOf(mat).offset.x).toBeCloseTo(-0.2, 6);
    expect(shared.map).toBe(foreignMaps[0]);
    expect(shared.map!.offset.x).toBeCloseTo(0.4, 6);
    disposeScrollableMaps(foreignMaps);
    scrollMaps(maps, -0.1, 0);
    expect(mapOf(mat).offset.x).toBeCloseTo(-0.3, 6);
    disposeScrollableMaps(maps);
    expect(a.material).toBe(slots);
    expect(b.material).toBe(slots);
  });

  it('two meshes under one TransportSurface share one material and one map', () => {
    const { mesh, surface } = belt({});
    const second = new Mesh(mesh.geometry, mesh.material);
    mesh.add(second);
    surface.initTransport();
    expect(second.material).toBe(mesh.material);
    expect((surface as unknown as { _texMaps: unknown[] })._texMaps).toHaveLength(1);
    surface.updateTextureAnimation(0.1);
    expect(mapOf(second.material as Material).offset.y).toBeCloseTo(0.1, 6);
    surface.dispose();
  });

  it('only slots with the given material name scroll', () => {
    const print = texMat('Print');
    const side = texMat('Side');
    const sideMap = side.map;
    const { mesh, surface } = belt({ ScrollMaterialName: 'Print' }, [print, side]);
    surface.updateTextureAnimation(0.1);
    const [a, b] = mesh.material as Material[];
    expect(mapOf(a).offset.y).toBeCloseTo(0.1, 6);
    expect(mapOf(b)).toBe(sideMap);
    expect(mapOf(b).offset.y).toBe(0);
  });

  it('cloneScrollableMaps clones a material shared by two meshes once', () => {
    const shared = texMat('Print');
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(), shared), new Mesh(new BoxGeometry(), shared));
    const maps = cloneScrollableMaps(root);
    expect(maps.length).toBe(1);
    expect(maps[0].userData[RV_SCROLLED_KEY]).toBe(true);
    scrollMaps(maps, 0.1, 0);
    expect(shared.map!.offset.x).toBeCloseTo(0.1, 6);
  });
});

describe('shared and owned scroll targets', () => {
  it.each([
    [false, false, false], [false, false, true], [false, true, true],
    [true, false, true], [true, true, true],
  ])('independent authored bases, tiling and still faces (owners %s/%s, split %s)', (ownA, ownB, splitB) => {
    const material = texMat('Print');
    const original = material.map!;
    original.offset.set(0.1, 0.2);
    original.repeat.set(2, 3);
    const a: Mesh = new Mesh(new BoxGeometry(), material);
    const b: Mesh = new Mesh(a.geometry, material);
    const first = prepareScrollTargets(a, { own: ownA, staticFaceAxis: ownA ? 'Z' : 'None', tiling: { u: 2, v: 3 }, offset: { u: 0.3, v: 0.4 } });
    scrollMaps(first.maps, 0.7, 0.8);
    const second = prepareScrollTargets(b, { own: ownB, staticFaceAxis: splitB ? 'Z' : 'None', tiling: { u: 4, v: 5 }, offset: { u: -0.3, v: -0.4 } });
    expect(first.maps).toHaveLength(1);
    expect(second.maps).toHaveLength(1);
    expect(second.maps[0].repeat.toArray()).toEqual([8, 15]);
    expect(second.maps[0].offset.x).toBeCloseTo(-0.2, 6);
    expect(second.maps[0].offset.y).toBeCloseTo(-0.2, 6);
    scrollMaps(second.maps, -0.5, -0.6);
    expect(first.maps[0].offset.x).toBeCloseTo(1.1, 6);
    if (splitB) expect(mapOf((b.material as Material[])[1])).toBe(original);
    if (ownA) expect(mapOf((a.material as Material[])[1])).toBe(original);
    resetMapOffsets(first.maps);
    resetMapOffsets(second.maps);
    expect(first.maps[0].offset.x).toBeCloseTo(0.4, 6);
    expect(second.maps[0].offset.x).toBeCloseTo(-0.2, 6);
    first.restore();
    scrollMaps(second.maps, -0.1, 0);
    const live = Array.isArray(b.material) ? b.material[0] : b.material;
    expect(mapOf(live)).toBe(second.maps[0]);
    expect(mapOf(live).offset.x).toBeCloseTo(-0.3, 6);
    second.restore();
    expect(a.material).toBe(material);
    expect(b.material).toBe(material);
    expect(material.map).toBe(original);
    expect(original.offset.toArray()).toEqual([0.1, 0.2]);
  });
});

describe('plan-2279 texture scroll — still faces', () => {
  it('splitStaticFaces puts the faces parallel to the axis into group 1', () => {
    const g = new BoxGeometry(1, 1, 1);
    const split = splitStaticFaces(g, new Vector3(0, 0, 1))!;
    expect(split).not.toBeNull();
    expect(split.groups).toEqual([
      { start: 0, count: 24, materialIndex: 0 },
      { start: 24, count: 12, materialIndex: 1 },
    ]);
    expect(split.index!.count).toBe(g.index!.count);
    // Attributes are shared with the source, the index is own.
    expect(split.getAttribute('position')).toBe(g.getAttribute('position'));
    expect(split.index).not.toBe(g.index);
  });

  it('answers null when no face is parallel to the axis', () => {
    const g = new BoxGeometry(1, 1, 1);
    expect(splitStaticFaces(g, new Vector3(1, 1, 1).normalize())).toBeNull();
  });

  it('StaticFaceAxis keeps the end faces on the unscrolled original material', () => {
    const mat = texMat('Print');
    const original = mat.map!;
    // Unity Z == glTF Z: the faces with normal +-Z are the still ones.
    const { mesh, surface } = belt({ StaticFaceAxis: 'Z' }, mat);
    expect(Array.isArray(mesh.material)).toBe(true);
    const [scrolled, still] = mesh.material as Material[];
    expect(still).not.toBe(mat);
    expect(mapOf(still)).toBe(original);
    surface.updateTextureAnimation(0.1);
    expect(mapOf(scrolled).offset.y).toBeCloseTo(0.1, 6);
    expect(original.offset.y).toBe(0);
    expect(mesh.geometry.groups.length).toBe(2);
    // One scrolled map: the split's copy, never cloned a second time.
    expect((surface as unknown as { _texMaps: unknown[] })._texMaps.length).toBe(1);
  });

  it('a second mesh sharing the material keeps scrolling when the roll is split', () => {
    const mat = texMat('Print');
    const root = new Group();
    const roll = new Mesh(new BoxGeometry(1, 1, 1), mat);
    const web = new Mesh(new BoxGeometry(1, 1, 1), mat);
    web.geometry.clearGroups();
    root.add(roll, web);
    const surface = new RVTransportSurface(root, AABB.fromHalfSize(root, new Vector3(0.5, 0.5, 0.5)));
    surface.TransportDirection.set(0, 0, 1);
    surface.rawLocalDir = { x: 0, y: 0, z: 1 };
    surface.AnimateSurface = true;
    surface.TextureScale = 10;
    surface.StaticFaceAxis = 'Z';
    surface.reapplyConfig();
    surface.initTransport();
    surface.drive = { currentSpeed: 100, name: 'd' } as unknown as RVDrive;
    surface.updateTextureAnimation(0.1);
    // Both meshes were split (both have Z faces); the original material is no longer
    // a still slot, so nothing that still uses it stands still by accident.
    expect(Array.isArray(roll.material)).toBe(true);
    expect((roll.material as unknown as Material[])[1]).not.toBe(mat);
  });

  it('StaticFaceAxis X follows the Unity convention (glTF X negated, still parallel)', () => {
    const { mesh } = belt({ StaticFaceAxis: 'X' });
    const groups = mesh.geometry.groups;
    expect(groups[1].count).toBe(12);
  });
});

describe('plan-2279 F3 — freezeScrolledMaterials', () => {
  it('freezes both prints of a shared-material belt pair while the owners keep scrolling', () => {
    const shared = texMat('Print');
    const root = new Group();
    const a = new Mesh(new BoxGeometry(), shared);
    const b = new Mesh(a.geometry, shared);
    root.add(a, b);
    const first = prepareScrollTargets(a);
    const second = prepareScrollTargets(b);
    scrollMaps(first.maps, 0.3, 0);
    scrollMaps(second.maps, -0.3, 0);
    const clone = root.clone();
    const frozen = freezeScrolledMaterials(clone)!;
    const maps = (clone.children as Mesh[]).map((mesh) => mapOf(mesh.material as Material));
    scrollMaps(first.maps, 0.2, 0);
    scrollMaps(second.maps, -0.2, 0);
    expect(maps[0].offset.x).toBeCloseTo(0.3, 6);
    expect(maps[1].offset.x).toBeCloseTo(-0.3, 6);
    expect(maps[0].userData[RV_SCROLLED_KEY]).toBeUndefined();
    frozen.dispose();
    first.restore();
    second.restore();
  });

  it('copies only materials with a scrolled map and freezes the offset', () => {
    const scrolledMat = texMat('Print');
    const plain = new MeshStandardMaterial({ color: 0x336699 });
    const root = new Group();
    const a = new Mesh(new BoxGeometry(), scrolledMat);
    const b = new Mesh(new BoxGeometry(), plain);
    root.add(a, b);
    const maps = cloneScrollableMaps(root);
    scrollMaps(maps, 0, 0.3);
    const clone = root.clone();
    const handle = freezeScrolledMaterials(clone)!;
    expect(handle).not.toBeNull();
    const [ca, cb] = clone.children as Mesh[];
    expect(ca.material).not.toBe(scrolledMat);
    expect(cb.material).toBe(plain);
    const frozen = mapOf(ca.material as Material);
    expect(frozen.image).toBe(maps[0].image);
    expect(frozen.offset.y).toBeCloseTo(0.3, 6);
    scrollMaps(maps, 0, 0.3);
    expect(frozen.offset.y).toBeCloseTo(0.3, 6);
    handle.dispose();
    handle.dispose(); // idempotent
  });

  it('answers null when nothing scrolls', () => {
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(), texMat('Print')));
    expect(freezeScrolledMaterials(root)).toBeNull();
  });
});

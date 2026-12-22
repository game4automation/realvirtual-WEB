// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2279 Phase 2 — a Source clone shows the print its template showed at
 * spawn time, through the production load (destructive bake).
 *
 * Reproducer (plan-2279 Plan Review R1 #1, measured here instead of assumed):
 *  - a TEXTURED template keeps its own material through the bake (a Source is
 *    `bake:'keep'`), and every clone gets the SAME material per slot — no uber
 *    material on either side;
 *  - an UNTEXTURED template is collapsed onto the shared uber material by the
 *    material pass, and so is its clone — slot equality, not "never uber";
 *  - the actual defect: a template whose map its TransportSurface SCROLLS shared
 *    that map with every clone, so a spawned part's print kept running with the
 *    belt. The clone now gets a frozen copy (offset at spawn time, image shared),
 *    freed when the MU is disposed.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import {
  BoxGeometry, DataTexture, Mesh, MeshStandardMaterial, Object3D, RGBAFormat, Scene, type Material, type Texture,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RVSource } from '../src/core/engine/rv-source';
import type { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import { scrollMaps } from '../src/core/engine/rv-texture-scroll';
import { loadBakedGLB } from './helpers/load-baked-glb';

function texture(): DataTexture {
  const t = new DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), 2, 2, RGBAFormat);
  t.needsUpdate = true;
  return t;
}

function part(name: string, material: Material, extras: Record<string, unknown>): Mesh {
  const m = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), material);
  m.name = name;
  m.userData.realvirtual = extras;
  return m;
}

/** Cell → Floor (mesh), Belt (TransportSurface) → Printed (Source), Plain (Source), Grey (Source). */
async function fixtureBytes(): Promise<ArrayBuffer> {
  const src = new Scene();
  src.name = 'Cell';
  const floor = new Mesh(new BoxGeometry(2, 0.01, 2), new MeshStandardMaterial({ color: 0x777777 }));
  floor.name = 'Floor';
  src.add(floor);
  const belt = new Object3D();
  belt.name = 'Belt';
  belt.userData.realvirtual = { TransportSurface: { TransportDirection: { x: 0, y: 0, z: 1 }, TextureScale: 10, AnimateSurface: true } };
  src.add(belt);
  const printedMat = new MeshStandardMaterial({ map: texture() });
  printedMat.name = 'Print';
  belt.add(part('Printed', printedMat, { Source: { Enabled: true }, MU: {} }));
  const plainMat = new MeshStandardMaterial({ map: texture() });
  plainMat.name = 'PlainPrint';
  const plain = part('Plain', plainMat, { Source: { Enabled: true }, MU: {} });
  plain.position.set(1, 0, 0);
  src.add(plain);
  const grey = part('Grey', new MeshStandardMaterial({ color: 0x224466 }), { Source: { Enabled: true }, MU: {} });
  grey.position.set(-1, 0, 0);
  src.add(grey);
  return (await new GLTFExporter().parseAsync(src, { binary: true })) as ArrayBuffer;
}

function componentAt<T>(result: LoadResult, path: string, type: string): T {
  const entry = result.registry.getComponentsAt(path)?.find(([t]) => t === type);
  expect(entry, `${type} at ${path}`).toBeDefined();
  return entry![1] as unknown as T;
}

function meshOf(root: Object3D): Mesh {
  let found: Mesh | null = null;
  root.traverse((o) => { if (!found && (o as Mesh).isMesh && !o.userData._isGhostOverlay && !o.userData._isSourceGhost) found = o as Mesh; });
  expect(found).not.toBeNull();
  return found!;
}

const slots = (m: Mesh): Material[] => (Array.isArray(m.material) ? m.material : [m.material]);
const mapOf = (m: Material): Texture | null => (m as MeshStandardMaterial).map ?? null;

describe('plan-2279 Phase 2 — Source clone keeps the template material (baked load)', () => {
  let result: LoadResult;
  beforeAll(async () => {
    result = await loadBakedGLB('source-clone-material.glb', new Scene(), { data: await fixtureBytes() });
  });

  it('a textured template: clone slots equal the template slots, no uber material', () => {
    const source = componentAt<RVSource>(result, 'Cell/Plain', 'Source');
    const template = meshOf(source.node);
    const real = slots(template);
    const mu = source.spawnMU(true) as RVMovingUnit;
    expect(mu).toBeTruthy();
    const clone = meshOf(mu.node);
    const cloneSlots = slots(clone);
    expect(cloneSlots.length).toBe(real.length);
    for (const m of cloneSlots) {
      expect(m.name).not.toBe('__rvUberMaterial');
      expect(mapOf(m)).not.toBeNull();
    }
    // Unscrolled: shared, not copied.
    expect(cloneSlots[0].name).toBe('PlainPrint');
    mu.dispose();
  });

  it('an untextured template: template and clone carry the same (uber) slot', () => {
    const source = componentAt<RVSource>(result, 'Cell/Grey', 'Source');
    const mu = source.spawnMU(true) as RVMovingUnit;
    const clone = meshOf(mu.node);
    const tmplMat = (source as unknown as { _hiddenFillMeshes: { mesh: Mesh; real: Material | Material[] }[] })._hiddenFillMeshes[0]?.real
      ?? meshOf(source.node).material;
    expect(clone.material).toBe(tmplMat);
    mu.dispose();
  });

  it('a template whose map the belt scrolls: the clone freezes the print at spawn time', () => {
    const surface = componentAt<RVTransportSurface>(result, 'Cell/Belt', 'TransportSurface');
    const maps = (surface as unknown as { _texMaps: Texture[] })._texMaps;
    expect(maps.length).toBeGreaterThan(0);
    scrollMaps(maps, 0, 0.25);
    const source = componentAt<RVSource>(result, 'Cell/Belt/Printed', 'Source');
    const mu = source.spawnMU(true) as RVMovingUnit;
    const clone = meshOf(mu.node);
    const map = mapOf(slots(clone)[0])!;
    expect(map).not.toBeNull();
    expect(maps).not.toContain(map);
    expect(map.image).toBe(maps[0].image);
    expect(map.offset.y).toBeCloseTo(maps[0].offset.y, 6);
    const frozen = map.offset.y;
    scrollMaps(maps, 0, 0.25);
    expect(map.offset.y).toBeCloseTo(frozen, 6);
    // Freed with the MU, once.
    let disposed = 0;
    map.addEventListener('dispose', () => { disposed++; });
    mu.dispose();
    mu.dispose();
    expect(disposed).toBe(1);
    // The template's own map is untouched by the clone's disposal.
    expect(maps[0].offset.y).toBeCloseTo(frozen + 0.25, 6);
  });
});

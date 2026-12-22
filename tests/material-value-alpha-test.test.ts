// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 1 (b) — image materials as `MaterialValue`:
 *  - `alphaTest` value → material → value, exported as glTF `MASK` + `alphaCutoff`;
 *  - the tile size (`textureScaleU/V`) of an image material without a preset persists in
 *    the `rvMaterialPreset` extras (and the cut-out of a transparent one, which exports as BLEND);
 *  - R1-5: after a save and a reload through the real loader, `materialToValue` returns the
 *    image as a data URL with tile size, cut-out and name, and the value can be changed;
 *  - R2-3 / R1-6: the name is part of an image material's identity — same name + same image
 *    share one instance, two names share one image `Source` and one image in the GLB;
 *  - value keys of plain and preset values are byte-identical to the keys before this change;
 *  - `flipY`: a save does not flip the picture.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { ClampToEdgeWrapping, Group, Mesh, PlaneGeometry, Scene, type Material, type MeshStandardMaterial, type Object3D } from 'three';
import {
  materialForValue, materialToValue, materialValueKey, waitForMaterialTextures, RV_MATERIAL_PRESET_KEY,
  setEmbeddedImageReader,
} from '../src/core/editor/rv-asset-material';
import { registerEmbeddedImageReader } from '../src/core/editor/rv-material-image';
import type { MaterialValue } from '../src/core/editor/rv-asset-ops';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { disposeComponentsInSubtree, loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';

type GlbJson = {
  images?: Array<{ bufferView?: number; mimeType?: string }>;
  bufferViews: Array<{ byteOffset?: number; byteLength: number }>;
  materials: Array<{ name?: string; alphaMode?: string; alphaCutoff?: number; extras?: Record<string, unknown> }>;
};

/** An 8 × 8 picture that is not symmetric top/bottom: red top half, green bottom half, one transparent texel. */
function asymmetricImageUrl(tint = 0): string {
  const canvas = document.createElement('canvas');
  canvas.width = 8;
  canvas.height = 8;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = `rgb(255,${tint},0)`;
  ctx.fillRect(0, 0, 8, 4);
  ctx.fillStyle = 'rgb(0,255,0)';
  ctx.fillRect(0, 4, 8, 4);
  ctx.clearRect(7, 7, 1, 1);
  return canvas.toDataURL('image/png');
}

const IMAGE = asymmetricImageUrl();

function imageValue(over: Partial<MaterialValue> = {}): MaterialValue {
  return {
    name: 'Sign-test', color: '#ffffff', metalness: 0, roughness: 0.8, opacity: 1, transparent: false,
    texture: IMAGE, textureScaleU: 0.5, textureScaleV: 0.5, alphaTest: 0.5, ...over,
  };
}

function plate(name: string, material: Material): Mesh {
  const mesh = new Mesh(new PlaneGeometry(0.2, 0.2), material);
  mesh.name = name;
  return mesh;
}

async function save(root: Object3D): Promise<{ bytes: ArrayBuffer; json: GlbJson }> {
  await waitForMaterialTextures(root);
  const bytes = await objectToGlb(root);
  return { bytes, json: parseGlbChunks(bytes).json as unknown as GlbJson };
}

/** The asset editor's authoring load — the real loader, as a reopened document. */
async function reload(bytes: ArrayBuffer, name: string): Promise<LoadResult> {
  return loadGLB(name, new Scene(), {
    data: bytes.slice(0), preserveHierarchy: true, preserveAuthoringHierarchy: true, loadKinematicsSidecar: false,
  });
}

function meshMaterial(root: Object3D, name: string): MeshStandardMaterial {
  const node = root.getObjectByName(name);
  expect(node, name).toBeDefined();
  let mat: Material | null = null;
  node!.traverse((n) => { if (!mat && (n as Mesh).isMesh) mat = (n as Mesh).material as Material; });
  expect(mat, `${name}: mesh material`).not.toBeNull();
  return mat as unknown as MeshStandardMaterial;
}

async function firstImagePixel(bytes: ArrayBuffer, json: GlbJson, x: number, y: number): Promise<number[]> {
  const image = json.images![0];
  const view = json.bufferViews[image.bufferView!];
  // The BIN chunk follows the JSON chunk: 8 bytes of chunk header, then the data.
  const { restOffset, bytes: all } = parseGlbChunks(bytes);
  const start = restOffset + 8 + (view.byteOffset ?? 0);
  const data = all.slice(start, start + view.byteLength);
  const bitmap = await createImageBitmap(new Blob([data], { type: image.mimeType }));
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  return [...ctx.getImageData(x, y, 1, 1).data];
}

describe('plan-2480 (b): alphaTest and image materials in MaterialValue', () => {
  // The editor registers the read-back (asset-editor feature body, MCP editor tools).
  beforeEach(() => { registerEmbeddedImageReader(); });

  it('without a registered reader a loaded image material is null as before; a materialForValue one still round-trips; after registration the read-back works', async () => {
    const value = imageValue({ name: 'Sign-reader' });
    const root = new Group();
    root.name = 'Doc';
    root.add(plate('Plate', materialForValue(value)));
    const { bytes } = await save(root);
    const loaded = await reload(bytes, 'image-material-reader.glb');
    try {
      setEmbeddedImageReader(null);
      expect(materialToValue(meshMaterial(loaded.root, 'Plate'))).toBeNull();
      expect(materialToValue(materialForValue(value))).toEqual(value);
      registerEmbeddedImageReader();
      const back = materialToValue(meshMaterial(loaded.root, 'Plate'));
      expect(back).toEqual(expect.objectContaining({ name: 'Sign-reader', alphaTest: 0.5, textureScaleU: 0.5 }));
      expect(back!.texture).toMatch(/^data:image\/png;base64,/);
    } finally {
      registerEmbeddedImageReader();
      disposeComponentsInSubtree(loaded.registry, loaded.root);
    }
  });

  it('alphaTest: value → material → value; a cut-out is not transparent; alphaTest 0 leaves the key unchanged', () => {
    const value = imageValue();
    const mat = materialForValue(value);
    expect(mat.alphaTest).toBe(0.5);
    expect(mat.transparent).toBe(false);
    expect(mat.map?.flipY).toBe(false);
    expect(mat.map?.repeat.x).toBeCloseTo(2); // 0.5 m per tile on metric UVs
    expect(mat.userData[RV_MATERIAL_PRESET_KEY]).toEqual({ presetId: '', textureScaleU: 0.5, textureScaleV: 0.5 });
    const back = materialToValue(mat);
    expect(back).toEqual(value);
    expect(materialValueKey(back!)).toBe(materialValueKey(value));
    const plain: MaterialValue = { name: 'Steel', color: '#8a8f94', metalness: 1, roughness: 0.45, opacity: 1, transparent: false };
    expect(materialValueKey({ ...plain, alphaTest: 0 })).toBe(materialValueKey(plain));
    expect(materialForValue({ ...plain, alphaTest: 0.4 }).alphaTest).toBe(0.4);
  });

  it('round trip value → material → value is stable: the same data URL string and the same key twice', () => {
    const first = materialToValue(materialForValue(imageValue({ name: 'Stable' })))!;
    const second = materialToValue(materialForValue(first))!;
    expect(second.texture).toBe(first.texture);
    expect(materialValueKey(second)).toBe(materialValueKey(first));
    expect(materialValueKey(materialToValue(materialForValue(second))!)).toBe(materialValueKey(first));
  });

  it('save → MASK + alphaCutoff + tile extras; reload → full value (R1-5); changing it after the reload works', async () => {
    const value = imageValue({ name: 'Sign-reload' });
    const root = new Group();
    root.name = 'Doc';
    root.add(plate('Plate', materialForValue(value)));
    const { bytes, json } = await save(root);
    const def = json.materials.find((m) => m.name === 'Sign-reload')!;
    expect(def.alphaMode).toBe('MASK');
    expect(def.alphaCutoff).toBe(0.5);
    expect(def.extras?.[RV_MATERIAL_PRESET_KEY]).toEqual({ presetId: '', textureScaleU: 0.5, textureScaleV: 0.5 });

    const loaded = await reload(bytes, 'image-material.glb');
    try {
      const mat = meshMaterial(loaded.root, 'Plate');
      const back = materialToValue(mat);
      expect(back).not.toBeNull();
      expect(back).toEqual(expect.objectContaining({
        name: 'Sign-reload', alphaTest: 0.5, textureScaleU: 0.5, textureScaleV: 0.5, transparent: false,
      }));
      expect(back!.texture).toMatch(/^data:image\/png;base64,/);
      // Stable after the reload too: value → material → value hands back the same string.
      const rebuilt = materialToValue(materialForValue(back!))!;
      expect(rebuilt.texture).toBe(back!.texture);
      expect(materialValueKey(rebuilt)).toBe(materialValueKey(back!));
      // Change the reloaded value: a new material with the new settings.
      const changed: MaterialValue = { ...back!, alphaTest: 0.25, textureScaleU: 0.25, textureScaleV: 0.25, roughness: 0.3 };
      const edited = materialForValue(changed);
      expect(edited).not.toBe(mat);
      expect(edited.alphaTest).toBe(0.25);
      expect(edited.roughness).toBeCloseTo(0.3);
      expect(edited.map?.repeat.x).toBeCloseTo(4);
      expect(edited.map?.source).toBe(materialForValue(back!).map?.source);
      expect(materialValueKey(materialToValue(edited)!)).toBe(materialValueKey(changed));
    } finally {
      disposeComponentsInSubtree(loaded.registry, loaded.root);
    }
  });

  it('a transparent cut-out exports as BLEND; the extras keep alphaTest and the reload gets it back', async () => {
    const value = imageValue({ name: 'Glass-sign', opacity: 0.6, transparent: true, alphaTest: 0.3 });
    const root = new Group();
    root.name = 'Doc';
    root.add(plate('Pane', materialForValue(value)));
    const { bytes, json } = await save(root);
    const def = json.materials.find((m) => m.name === 'Glass-sign')!;
    expect(def.alphaMode).toBe('BLEND');
    expect(def.extras?.[RV_MATERIAL_PRESET_KEY]).toEqual({ presetId: '', textureScaleU: 0.5, textureScaleV: 0.5, alphaTest: 0.3 });
    const loaded = await reload(bytes, 'image-material-blend.glb');
    try {
      const back = materialToValue(meshMaterial(loaded.root, 'Pane'));
      expect(back).toEqual(expect.objectContaining({ name: 'Glass-sign', alphaTest: 0.3, transparent: true }));
      expect(back!.opacity).toBeCloseTo(0.6);
    } finally {
      disposeComponentsInSubtree(loaded.registry, loaded.root);
    }
  });

  it('an image material without tile size or cut-out writes no extras (nothing to keep)', () => {
    const mat = materialForValue(imageValue({ name: 'Bare', textureScaleU: undefined, textureScaleV: undefined, alphaTest: undefined }));
    expect(mat.userData[RV_MATERIAL_PRESET_KEY]).toBeUndefined();
    expect(mat.alphaTest).toBe(0);
  });

  it('identity (R2-3, R1-6): same name ×10 → one instance; two names → two instances, one Source, one image; names survive save/reload', async () => {
    const a = imageValue({ name: 'Sign-a' });
    const b = imageValue({ name: 'Sign-b' });
    const shared = materialForValue(a);
    for (let i = 0; i < 10; i++) expect(materialForValue({ ...a })).toBe(shared);
    const other = materialForValue(b);
    expect(other).not.toBe(shared);
    expect(other.map?.source).toBe(shared.map?.source);
    expect(materialValueKey(a)).not.toBe(materialValueKey(b));

    const root = new Group();
    root.name = 'Doc';
    for (let i = 0; i < 10; i++) root.add(plate(`A${i}`, materialForValue({ ...a })));
    root.add(plate('B0', materialForValue({ ...b })));
    const { bytes, json } = await save(root);
    expect(json.images).toHaveLength(1);
    expect(json.materials.map((m) => m.name).sort()).toEqual(['Sign-a', 'Sign-b']);

    const loaded = await reload(bytes, 'image-material-identity.glb');
    try {
      for (let i = 0; i < 10; i++) expect(meshMaterial(loaded.root, `A${i}`).name).toBe('Sign-a');
      expect(meshMaterial(loaded.root, 'B0').name).toBe('Sign-b');
      const va = materialToValue(meshMaterial(loaded.root, 'A0'))!;
      const vb = materialToValue(meshMaterial(loaded.root, 'B0'))!;
      expect(va.name).toBe('Sign-a');
      expect(vb.name).toBe('Sign-b');
      expect(materialValueKey(va)).not.toBe(materialValueKey(vb));
    } finally {
      disposeComponentsInSubtree(loaded.registry, loaded.root);
    }
  });

  it('key stability: keys of plain and preset values are byte-identical to the keys before plan-2480', () => {
    // Pinned from the unchanged plan-675 `materialValueKey` (run on a verbatim copy of the
    // function at HEAD 9e75886cb before this change; see the report of piece (b)).
    expect(materialValueKey({ name: 'Steel', color: '#8a8f94', metalness: 1, roughness: 0.45, opacity: 1, transparent: false }))
      .toBe('#8a8f94|1000|450|1000|0|-|1000|');
    expect(materialValueKey({
      name: 'Glass', color: '#aaccee', metalness: 0, roughness: 0.1, opacity: 0.3, transparent: true,
      emissive: '#112233', emissiveIntensity: 2,
    })).toBe('#aaccee|0|100|300|1|#112233|2000|');
    expect(materialValueKey({
      name: 'Brushed', color: '#c0c0c0', metalness: 1, roughness: 0.35, opacity: 1, transparent: false,
      texture: 'data:image/png;base64,AAAA', ormTexture: 'data:image/png;base64,BBBB',
      presetId: 'tex-alu-brushed', textureScaleU: 0.25, textureScaleV: 0.5,
    })).toBe('#c0c0c0|1000|350|1000|0|-|1000|data:image/png;base64,AAAA|data:image/png;base64,BBBB||tex-alu-brushed|250|500|');
    expect(materialValueKey({
      name: 'Roller', color: '#333333', metalness: 0, roughness: 0.8, opacity: 1, transparent: false,
      texture: 'data:image/png;base64,CCCC', presetId: 'tex-roller-mantle-spin', textureScaleU: 4, spin: 'roller',
    })).toBe('#333333|0|800|1000|0|-|1000|data:image/png;base64,CCCC|||tex-roller-mantle-spin|4000||roller');
    // A preset keeps sharing across names; an image material does not.
    const preset: MaterialValue = { name: 'P', color: '#ffffff', metalness: 0, roughness: 1, opacity: 1, transparent: false, texture: 'data:image/png;base64,DDDD', presetId: 'tex-x' };
    expect(materialValueKey({ ...preset, name: 'Q' })).toBe(materialValueKey(preset));
    expect(materialValueKey(imageValue({ name: 'X' }))).not.toBe(materialValueKey(imageValue({ name: 'Y' })));
  });

  it('flipY: a saved image material is not vertically flipped (top-row texel stays on top)', async () => {
    const root = new Group();
    root.name = 'Doc';
    root.add(plate('Flip', materialForValue(imageValue({ name: 'Flip', texture: asymmetricImageUrl(10) }))));
    const { bytes, json } = await save(root);
    const [r, g] = await firstImagePixel(bytes, json, 0, 0);
    expect(r).toBeGreaterThan(200); // red top half
    expect(g).toBeLessThan(50);
    const [r2, g2] = await firstImagePixel(bytes, json, 0, 7);
    expect(r2).toBeLessThan(50); // green bottom half
    expect(g2).toBeGreaterThan(200);
  });

  it('an existing textured file without the new extras loads as before (PalletScanner.glb sign material)', async () => {
    const res = await fetch('/library/PalletHandling/PalletScanner.glb');
    expect(res.ok).toBe(true);
    const loaded = await reload(await res.arrayBuffer(), 'PalletScanner.glb');
    try {
      const mat = meshMaterial(loaded.root, 'Sign');
      // The loaded material itself is untouched by plan-2480: glTF MASK, map, no rv extras.
      expect(mat.userData[RV_MATERIAL_PRESET_KEY]).toBeUndefined();
      expect(mat.transparent).toBe(false);
      expect(mat.alphaTest).toBeGreaterThan(0);
      expect(mat.map).toBeTruthy();
      // Before plan-2480 every map without `rvPresetTexture` made the value null. The Unity
      // sign map samples with clamp-to-edge, which a value cannot describe (its maps repeat),
      // so the value stays null — unchanged — instead of a lossy read-back.
      expect(mat.map!.wrapS).toBe(ClampToEdgeWrapping);
      expect(materialToValue(mat)).toBeNull();
    } finally {
      disposeComponentsInSubtree(loaded.registry, loaded.root);
    }
  });
});

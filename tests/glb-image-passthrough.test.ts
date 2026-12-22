// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #471 (2026-11-20) — a web save passes an unchanged image through byte for byte.
 *
 * The stock GLTFExporter decodes every texture into a canvas and encodes it again on
 * every save: one more JPEG generation each time, PNGs grow and lose their image name.
 * Found on the Delta Packaging cell (conveyor normal map, three named PNGs). Now an image
 * that came from a loaded GLB and was not replaced in the session is written with its
 * original bytes, mimeType and name; a replaced texture is still encoded.
 */

import { describe, expect, it } from 'vitest';
import { CanvasTexture, Mesh, MeshStandardMaterial, PlaneGeometry, Scene, SRGBColorSpace, type Texture } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { parseGlbCollectingResources } from '../src/core/engine/rv-binary-resources';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';

interface ImageDef { mimeType?: string; name?: string; bufferView?: number }
interface Json { images?: ImageDef[]; bufferViews: { byteOffset?: number; byteLength: number }[] }

/** Image bytes per image index, with mimeType and name. */
function imagesOf(glb: ArrayBuffer | Uint8Array): { mimeType?: string; name?: string; bytes: string }[] {
  const chunks = parseGlbChunks(glb) as unknown as { json: Json; restOffset: number; bytes: Uint8Array };
  // The BIN chunk payload starts 8 bytes (length + type) after its header offset.
  const bin = chunks.bytes.subarray(chunks.restOffset + 8);
  return (chunks.json.images ?? []).map((im) => {
    const view = chunks.json.bufferViews[im.bufferView!];
    const bytes = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
    let hash = 0;
    for (let i = 0; i < bytes.length; i++) hash = (hash * 31 + bytes[i]) | 0;
    return { mimeType: im.mimeType, name: im.name, bytes: `${bytes.length}:${hash}` };
  });
}

function canvasTexture(color: string, mimeType: string): Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 32;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = color; ctx.fillRect(0, 0, 64, 32);
  ctx.fillStyle = '#fff'; ctx.fillRect(8, 8, 20, 10); // some structure, so a JPEG re-encode is lossy
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.userData.mimeType = mimeType;
  return tex;
}

/** A source GLB as an authoring tool would write it: a JPEG base map, a NAMED PNG normal map. */
async function sourceGlb(): Promise<ArrayBuffer> {
  const scene = new Scene();
  const mat = new MeshStandardMaterial({ map: canvasTexture('#a33', 'image/jpeg'), normalMap: canvasTexture('#88f', 'image/png') });
  scene.add(new Mesh(new PlaneGeometry(1, 1), mat));
  const glb = await new GLTFExporter().parseAsync(scene, { binary: true }) as ArrayBuffer;
  const chunks = parseGlbChunks(glb) as unknown as { json: Json };
  const png = chunks.json.images!.find((im) => im.mimeType === 'image/png')!;
  png.name = 'sign-realvirtual';
  const named = rebuildGlbWithJson(chunks as never);
  return named.buffer.slice(named.byteOffset, named.byteOffset + named.byteLength) as ArrayBuffer;
}

async function load(glb: ArrayBuffer, id: string) {
  const gltf = await parseGlbCollectingResources(glb.slice(0), id, gltfLoader) as unknown as { scene: Scene };
  return gltf.scene;
}

describe('LOP #471: an unchanged image is saved with its original bytes', () => {
  it('load -> save -> load -> save: bytes, mimeType and name identical', async () => {
    const original = await sourceGlb();
    const before = imagesOf(original);
    expect(before.map((i) => i.mimeType).sort()).toEqual(['image/jpeg', 'image/png']);

    const first = await objectToGlb(await load(original, 'lop471-a'));
    expect(imagesOf(first)).toEqual(before);

    const second = await objectToGlb(await load(first, 'lop471-b'));
    expect(imagesOf(second)).toEqual(before);
  });

  it('a texture replaced in the session is encoded, the untouched one still passes through', async () => {
    const original = await sourceGlb();
    const before = imagesOf(original);
    const scene = await load(original, 'lop471-c');
    let mat: MeshStandardMaterial | null = null;
    scene.traverse((o) => { if ((o as Mesh).isMesh) mat = (o as Mesh).material as MeshStandardMaterial; });
    mat!.map = canvasTexture('#3a3', 'image/jpeg'); // a new picture
    const out = imagesOf(await objectToGlb(scene));
    const png = before.find((i) => i.mimeType === 'image/png')!;
    const jpeg = before.find((i) => i.mimeType === 'image/jpeg')!;
    expect(out).toContainEqual(png);                                   // untouched: byte identical, named
    expect(out.some((i) => i.mimeType === 'image/jpeg' && i.bytes !== jpeg.bytes)).toBe(true); // replaced: new bytes
    expect(out.some((i) => i.bytes === jpeg.bytes)).toBe(false);        // the old picture is not written
  });
});

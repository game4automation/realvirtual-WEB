// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-glb-image-sources — a saved image keeps the bytes it was loaded with (LOP #471).
 *
 * The stock `GLTFExporter` decodes every texture into a canvas and encodes it again on
 * every save: each save of a JPEG texture is one more lossy generation, a PNG grows and
 * loses its image name. Here the ONE parse wrapper (`parseGlbCollectingResources`)
 * records, per decoded image object, the original image bytes, mimeType and name; the
 * ONE serializer (`objectToGlb`) installs {@link installImagePassthrough} on its
 * exporter, which writes a recorded image with those bytes instead of re-encoding it.
 *
 * "Unchanged" is the identity of the decoded image object: a texture whose picture is
 * replaced in the session carries a different image object and is encoded as before;
 * a runtime clone of a texture (`texture.clone()`) shares the image and passes through.
 * Only images of the plain `source` form with an embedded bufferView are recorded, and
 * only an unflipped use (glTF textures load with `flipY = false`) is passed through.
 *
 * Memory: the compressed image bytes are kept (a copy, not a view that would pin the
 * whole GLB) for as long as the decoded image object lives - a WeakMap, freed with it.
 */

import type { Object3D } from 'three';

/** The original encoding of a decoded image. */
export interface GlbImageSource {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly name?: string;
}

const SOURCES = new WeakMap<object, GlbImageSource>();

/** The recorded original encoding of a decoded image (`texture.image`), if any. */
export function glbImageSourceOf(image: unknown): GlbImageSource | undefined {
  return image && typeof image === 'object' ? SOURCES.get(image) : undefined;
}

interface ImageDefLike { bufferView?: number; mimeType?: string; name?: string; uri?: string }
interface GltfJsonLike {
  textures?: { source?: number }[];
  images?: ImageDefLike[];
  bufferViews?: { buffer?: number; byteOffset?: number; byteLength: number }[];
}
interface DecodedLike {
  parser?: { json?: GltfJsonLike; associations?: Map<unknown, { textures?: number } | undefined> };
  scene?: Object3D;
}

const GLB_HEADER = 12;
const CHUNK_PREFIX = 8;
const CHUNK_BIN = 0x004e4942;

/** The BIN chunk payload of a GLB, or null. */
function binChunk(glb: Uint8Array): Uint8Array | null {
  if (glb.byteLength < GLB_HEADER + CHUNK_PREFIX) return null;
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  let offset = GLB_HEADER;
  while (offset + CHUNK_PREFIX <= glb.byteLength) {
    const length = dv.getUint32(offset, true);
    const type = dv.getUint32(offset + 4, true);
    if (type === CHUNK_BIN) return glb.subarray(offset + CHUNK_PREFIX, offset + CHUNK_PREFIX + length);
    offset += CHUNK_PREFIX + length;
  }
  return null;
}

/**
 * Record the original encoding of every texture image a GLB parse decoded. Called by the
 * parse wrapper while the parser JSON still exists. Never throws on malformed input.
 */
export function recordGlbImageSources(decoded: unknown, glb: ArrayBuffer | Uint8Array): number {
  const parser = (decoded as DecodedLike | null)?.parser;
  const json = parser?.json;
  if (!parser?.associations || !json?.textures || !json.images || !json.bufferViews) return 0;
  const bin = binChunk(glb instanceof Uint8Array ? glb : new Uint8Array(glb));
  if (!bin) return 0;
  let recorded = 0;
  for (const [key, ref] of parser.associations) {
    const texture = key as { isTexture?: boolean; image?: unknown };
    if (!texture?.isTexture || ref?.textures === undefined) continue;
    const image = texture.image;
    if (!image || typeof image !== 'object' || SOURCES.has(image)) continue;
    const source = json.textures[ref.textures]?.source;
    const def = source === undefined ? undefined : json.images[source];
    if (!def || def.bufferView === undefined || !def.mimeType) continue;
    const view = json.bufferViews[def.bufferView];
    if (!view || (view.buffer ?? 0) !== 0) continue;
    const start = view.byteOffset ?? 0;
    if (start + view.byteLength > bin.byteLength) continue;
    SOURCES.set(image, {
      bytes: bin.slice(start, start + view.byteLength),
      mimeType: def.mimeType,
      ...(def.name ? { name: def.name } : {}),
    });
    recorded++;
  }
  return recorded;
}

/** The part of three's GLTFWriter the passthrough touches. */
interface WriterLike {
  options: { binary?: boolean };
  cache: { images: Map<unknown, Record<string, number>> };
  json: { images?: ImageDefLike[] };
  pending: Promise<unknown>[];
  processImage(image: unknown, format: unknown, flipY: boolean, mimeType?: string): number;
  processBufferViewImage(blob: Blob): Promise<number>;
}

const PASSTHROUGH_KEY = 'rv-original-bytes';

/**
 * Make `writer.processImage` write a recorded, unflipped image with its original bytes,
 * mimeType and name (one image entry per decoded image, like the stock cache). Every
 * other image takes the stock path. For `GLTFExporter.register`.
 */
export function installImagePassthrough(writer: WriterLike): void {
  const encode = writer.processImage.bind(writer);
  writer.processImage = (image, format, flipY, mimeType) => {
    const source = glbImageSourceOf(image);
    if (!source || flipY !== false || writer.options.binary !== true) return encode(image, format, flipY, mimeType);
    let cached = writer.cache.images.get(image);
    if (!cached) { cached = {}; writer.cache.images.set(image, cached); }
    const hit = cached[PASSTHROUGH_KEY];
    if (hit !== undefined) return hit;
    const def: ImageDefLike = { mimeType: source.mimeType, ...(source.name ? { name: source.name } : {}) };
    writer.pending.push(writer.processBufferViewImage(new Blob([source.bytes as BlobPart], { type: source.mimeType }))
      .then((bufferView) => { def.bufferView = bufferView; }));
    const images = (writer.json.images ??= []);
    const index = images.push(def) - 1;
    cached[PASSTHROUGH_KEY] = index;
    return index;
  };
}

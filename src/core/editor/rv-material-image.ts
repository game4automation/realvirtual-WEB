// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-material-image — the read-back of an embedded colour image as a data URL
 * (plan-2480 R1-5), so an image material without a preset is a `MaterialValue`
 * after a reload too.
 *
 * An EDITOR capability, deliberately outside the startup graph: nothing in the
 * eager graph imports this module. `rv-asset-material.ts` only holds the
 * injection point; `registerEmbeddedImageReader()` installs this reader. Who
 * calls it: the asset-editor feature body (`P/src/features/asset-editor.body.ts`,
 * before the editor plugin exists) and the MCP editor tools
 * (`rv-mcp-editor-tools.ts`, before their material query).
 *
 * Identity: the data URL is cached per image `Source`. A map built by
 * `materialForValue` never reaches this reader — it carries its URL as
 * `rvPresetTexture`. A map that arrived through a GLB is drawn into a canvas
 * ONCE per source and encoded the way GLTFExporter writes it (PNG; JPEG/WebP
 * only for an opaque image whose texture says it came in as such); every later
 * call is a map lookup, so value → material → value hands back the same string.
 *
 * Cost and where it runs: one `drawImage` + `getImageData` alpha scan +
 * `toDataURL` per distinct image, on the main thread, the first time an
 * editor path asks for the value of a material wearing it (Materials window,
 * material "Select", inverse capture of `setMaterial`, regenerate of a recipe
 * child, MCP appearance groups, SolidCraft colour sync). No load, bake, render
 * or HMI path calls it.
 */

import { RepeatWrapping, SRGBColorSpace, type Texture } from 'three';
import { setEmbeddedImageReader, type EmbeddedImageReader } from './rv-asset-material';

/** Data URL per image source (`Texture.source`, shared by clones). */
const DATA_URLS = new WeakMap<object, string>();

type SizedImage = CanvasImageSource & { width: number; height: number };

function drawableImage(image: unknown): SizedImage | null {
  if (!image || typeof image !== 'object') return null;
  const drawable =
    (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) ||
    (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) ||
    (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) ||
    (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas);
  if (!drawable) return null;
  const sized = image as SizedImage;
  return sized.width > 0 && sized.height > 0 ? sized : null;
}

/**
 * True when an embedded colour map is fully described by a value: the sampler
 * state `materialForValue` builds (no flip, repeat wrapping, UV set 0, sRGB, no
 * offset or rotation) and the repeat its tile size implies. Anything else would
 * change the picture on the way back, so such a material stays `null`.
 */
function isValueImageMap(t: Texture, repeat: [number, number]): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));
  return t.flipY === false && t.wrapS === RepeatWrapping && t.wrapT === RepeatWrapping
    && t.channel === 0 && t.colorSpace === SRGBColorSpace
    && t.offset.x === 0 && t.offset.y === 0 && t.rotation === 0
    && near(t.repeat.x, repeat[0]) && near(t.repeat.y, repeat[1]);
}

/** The pixels of `texture` as a data URL, or `null` (not decoded, foreign type, tainted canvas, no DOM). */
function encodeImage(texture: Texture): string | null {
  const hit = DATA_URLS.get(texture.source);
  if (hit) return hit;
  const image = drawableImage(texture.image);
  if (!image || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  let url: string;
  try {
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let alpha = false;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i] < 255) { alpha = true; break; }
    const declared = (texture.userData as { mimeType?: unknown } | undefined)?.mimeType;
    const mime = !alpha && (declared === 'image/jpeg' || declared === 'image/webp') ? declared : 'image/png';
    url = canvas.toDataURL(mime);
  } catch {
    return null; // a cross-origin image taints the canvas; such a map is not a value
  }
  DATA_URLS.set(texture.source, url);
  return url;
}

/** The reader `materialToValue` uses once registered. */
export const embeddedImageReader: EmbeddedImageReader = {
  canRead: (map) => DATA_URLS.has(map.source) || drawableImage(map.image) !== null,
  read: (map, repeat) => (isValueImageMap(map, repeat) ? encodeImage(map) : null),
};

/** Install the read-back in `rv-asset-material.ts`. Idempotent. */
export function registerEmbeddedImageReader(): void {
  setEmbeddedImageReader(embeddedImageReader);
}

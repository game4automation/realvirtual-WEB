// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { DataTexture, EquirectangularReflectionMapping, PMREMGenerator, type WebGLRenderer } from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import type { RVEmbedLookResource } from './rv-embed-look-jobs';

export interface RVEmbedEnvironment extends RVEmbedLookResource {
  readonly texture: import('three').Texture;
}

/** Only dynamically imported by the viewer, after its fallback frame. */
export async function loadEmbedEnvironment(
  renderer: WebGLRenderer, url: string, signal: AbortSignal,
): Promise<RVEmbedEnvironment> {
  signal.throwIfAborted();
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HDR fetch failed (${response.status}): ${url}`);
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  // Parse before allocating a texture: malformed HDR data owns no GPU resource.
  const data = new HDRLoader().parse(bytes);
  const source = new DataTexture(data.data, data.width, data.height, data.format, data.type);
  source.colorSpace = data.colorSpace ?? source.colorSpace;
  source.minFilter = data.minFilter ?? source.minFilter;
  source.magFilter = data.magFilter ?? source.magFilter;
  source.generateMipmaps = data.generateMipmaps ?? false;
  source.flipY = data.flipY ?? true;
  source.mapping = EquirectangularReflectionMapping;
  source.needsUpdate = true;
  let pmrem: PMREMGenerator | undefined;
  let target: ReturnType<PMREMGenerator['fromEquirectangular']> | undefined;
  try {
    signal.throwIfAborted();
    pmrem = new PMREMGenerator(renderer);
    target = pmrem.fromEquirectangular(source);
    signal.throwIfAborted();
    const owned = target;
    let disposed = false;
    return {
      texture: owned.texture,
      dispose() {
        if (disposed) return;
        disposed = true;
        owned.dispose();
      },
    };
  } catch (error) {
    target?.dispose();
    throw error;
  } finally {
    source.dispose();
    pmrem?.dispose();
  }
}

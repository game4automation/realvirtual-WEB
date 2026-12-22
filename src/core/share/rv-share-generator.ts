// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { ensureDefaultSceneExtras, parseGlbChunks, rebuildGlbWithJson } from '../persistence/rv-glb-chunks';
import { parseShareMeta, RV_SHARE_KEY, RV_SHARE_VERSION, type RvShareMeta } from './rv-share-meta';
import { stampedBlob } from './rv-share-blob';

/** Stamp the generator and optional share metadata, keeping the binary tail intact. */
export function stampGeneratorGlb(bytes: ArrayBuffer | Uint8Array, meta?: RvShareMeta): ArrayBuffer {
  return rebuildGlbWithJson(stamp(bytes, meta)).buffer as ArrayBuffer;
}

export function stampGeneratorBlob(bytes: ArrayBuffer, meta: RvShareMeta): Blob {
  const chunks = stamp(bytes, meta);
  return stampedBlob(chunks.json, chunks.bytes.subarray(chunks.restOffset));
}

function stamp(bytes: ArrayBuffer | Uint8Array, meta?: RvShareMeta) {
  const chunks = parseGlbChunks(bytes);
  const mode = meta ? parseShareMeta({ [RV_SHARE_KEY]: meta })?.mode : undefined;
  const asset = chunks.json.asset;
  chunks.json.asset = {
    ...(asset && typeof asset === 'object' && !Array.isArray(asset) ? asset : {}),
    generator: `realvirtual WEB ${__RV_VERSION__}`,
  };
  if (meta) ensureDefaultSceneExtras(chunks.json)[RV_SHARE_KEY] = {
    v: RV_SHARE_VERSION,
    ...(meta.name ? { name: meta.name } : {}),
    ...(meta.level ? { level: meta.level } : {}),
    ...(mode ? { mode } : {}),
    allowDownload: false,
  };
  return chunks;
}

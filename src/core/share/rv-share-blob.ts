// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Sha256 } from '../engine/rv-sha256';
import { rebuildGlbWithJson } from '../persistence/rv-glb-chunks';

export interface ShareParts {
  json: Record<string, unknown>;
  tail: Blob;
  byteLength: number;
}
export type ShareInput = ArrayBuffer | ShareParts;

/** Rebuild only the GLB header and JSON. BIN chunks (including signed documents) stay opaque. */
export function stampedBlob(json: Record<string, unknown>, tail: Blob | Uint8Array): Blob {
  const head = rebuildGlbWithJson({ json, bytes: new Uint8Array(0), restOffset: 0 });
  const length = head.length + (tail instanceof Blob ? tail.size : tail.length);
  new DataView(head.buffer, head.byteOffset).setUint32(8, length, true);
  return new Blob([head as BlobPart, tail as BlobPart]);
}

const BLOCK = 4 * 1024 * 1024;
export async function hashShareBytes(input: Blob | Uint8Array, signal?: AbortSignal): Promise<string> {
  const sha = new Sha256();
  const length = input instanceof Blob ? input.size : input.length;
  for (let at = 0; at < length; at += BLOCK) {
    signal?.throwIfAborted();
    sha.update(input instanceof Blob
      ? new Uint8Array(await input.slice(at, at + BLOCK).arrayBuffer())
      : input.subarray(at, at + BLOCK));
    if (!(input instanceof Blob) && at + BLOCK < length) await new Promise(resolve => setTimeout(resolve, 0));
  }
  signal?.throwIfAborted();
  return sha.digestHex();
}

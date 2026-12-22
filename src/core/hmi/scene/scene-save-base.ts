// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

interface SceneSaveBakeOptions {
  projected: boolean;
  cachedRootBytes: ArrayBuffer | null;
  rootBytes: () => Promise<ArrayBuffer | null>;
  bake: () => Promise<Uint8Array | null>;
}

type SceneSaveBakeResult =
  | { bytes: Uint8Array; baseBytes: ArrayBuffer }
  | { bytes: null; baseBytes: null };

/**
 * A first save / Save As keeps the log, so its root source must survive the
 * document-key change. Resolve it after the bake (which may load it lazily),
 * before any write or root-key change. A marker's effective base belongs to
 * that marker and must never replace the root of the full retained log.
 */
export async function bakeWithRetainedRoot(options: SceneSaveBakeOptions): Promise<SceneSaveBakeResult> {
  const bytes = await options.bake();
  if (!bytes) return { bytes: null, baseBytes: null };
  // A bound projection keeps its original source until the authored handback.
  // Preserve its existing output fallback only when no source was cached.
  const baseBytes = options.projected
    ? options.cachedRootBytes
      ?? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    : await options.rootBytes();
  // No output fallback for a retained scene log, even when its root is absent.
  if (!baseBytes) return { bytes: null, baseBytes: null };
  return { bytes, baseBytes };
}

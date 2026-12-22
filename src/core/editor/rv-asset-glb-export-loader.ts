// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { importChunk, canRetryChunk, type ChunkImportState } from '../rv-chunk-import';

type AssetGlbExporter = typeof import('./rv-asset-glb-export');

let pending: Promise<AssetGlbExporter> | undefined;
const delivery: ChunkImportState = { failedUrl: null, retries: 0, importFailures: 0 };

/** Share warm-up and save requests; a failed chunk request must allow a retry. */
export function loadAssetGlbExporter(): Promise<AssetGlbExporter> {
  return pending ??= importChunk(delivery, () => import('./rv-asset-glb-export')).catch((error: unknown) => {
    pending = undefined;
    if (!canRetryChunk(delivery)) {
      throw new Error(`${error instanceof Error ? error.message : String(error)} Reload the page to load the exporter; your work is kept by the autosave.`, { cause: error });
    }
    throw error;
  });
}

/** Start dev-server transforms/chunk delivery while the user enters authoring. */
export function warmAssetGlbExporter(): void {
  // A speculative failure is reported by the save path if an actual save fails.
  void loadAssetGlbExporter().catch(() => {});
}

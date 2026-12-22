// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 post-impl A18: which origin list on the shared-model card belongs to a
 * share PACKAGE (placed assets, receiver note "view and run only") and which to a
 * single-file share with flatten provenance (`rv_embedded_origins`, the previous line).
 *
 * The package receiver marks the list it hands to the card; the lazy asset list asks.
 * Kept out of the eager card and store (bundle-eager ratchet, D37): only the lazy
 * package receiver and the lazy asset list import this module.
 */
import type { EmbeddedOrigin } from '../engine/rv-glb-flatten';

const packaged = new WeakSet<readonly EmbeddedOrigin[]>();

/** Mark `origins` as the placed documents of a share package. */
export function markPackageOrigins<T extends readonly EmbeddedOrigin[]>(origins: T): T {
  packaged.add(origins);
  return origins;
}

/** Was `origins` produced by a share package? */
export function isPackageOrigins(origins: readonly EmbeddedOrigin[]): boolean {
  return packaged.has(origins);
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Patch authored ids only; preserve every non-JSON chunk byte for byte. */
export function applyHideToGlb(bytes: ArrayBuffer, ids: readonly string[]): {
  bytes: ArrayBuffer;
  applied: string[];
  missing: string[];
};

/** The authored GLB fields used by the shared, DOM-free transformations. */
export interface GlbDocument {
  nodes?: Array<{ extras?: { realvirtual?: Record<string, unknown> } }>;
}
export function patchGlbJson<T>(bytes: ArrayBuffer, mutate: (doc: GlbDocument) => T): {
  bytes: ArrayBuffer;
  result: T;
};
export function nodesById(doc: GlbDocument, id: string): NonNullable<GlbDocument['nodes']>;

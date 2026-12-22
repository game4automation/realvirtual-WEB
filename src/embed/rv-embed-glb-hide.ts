// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// One DOM-free implementation is shared with the plain-Node hero preparation script.
export { applyHideToGlb } from './rv-embed-glb-hide-core.mjs';

/** Canonical variant identity also isolates the loader's URL-based asset id. */
export function hideModelKey(source: string, ids: readonly string[]): string {
  return source + '#hide=' + [...new Set(ids.map(id => id.replace(/^#/, '')))].sort().map(encodeURIComponent).join(',');
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export function prepareHeroGlb(originalBytes: Uint8Array, hideIds: string[], options?: {
  removeComponents?: Array<{ node: string; component: string }>;
}): {
  bytes: Uint8Array<ArrayBuffer>;
  applied: string[];
  removed: Array<{ node: string; component: string }>;
};

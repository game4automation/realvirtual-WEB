// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { NodeLinkConnectionDragPayload } from './node-link-drag-store';

/**
 * Fallback drop resolver consulted when no DOM target accepted the drop —
 * the ConnectionSystemPlugin registers a raycast-into-the-3D-scene resolver
 * here (scene-drag-open pattern). Returns true when it consumed the drop.
 */
export let dropFallback: ((x: number, y: number, payload: NodeLinkConnectionDragPayload) => boolean) | null = null;

export function setNodeLinkDropFallback(
  fn: ((x: number, y: number, payload: NodeLinkConnectionDragPayload) => boolean) | null,
): void {
  dropFallback = fn;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ZoomSpec } from './panel-zoom-body';

/**
 * The only zoom helper a window needs at first render (a remembered factor must
 * apply before the lazy `panel-zoom-body` arrives): clamp a stored or dragged
 * factor into the spec range; garbage becomes 1.
 */
export function clampZoom(z: number, spec: ZoomSpec): number {
  if (!Number.isFinite(z)) return Math.min(spec.max, Math.max(spec.min, 1));
  return Math.min(spec.max, Math.max(spec.min, z));
}

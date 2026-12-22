// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Dark glass for hover tooltip cards; object-action toolbars use the lighter scene glass. */
export const TOOLTIP_SURFACE_SX = {
  bgcolor: 'rgba(18, 18, 18, 0.88)',
  backgroundImage: 'none',
  backdropFilter: 'blur(calc(12px * var(--rv-ui-blur-scale, 1)))',
  borderRadius: 1,
  border: '1px solid rgba(255,255,255,0.1)',
  boxShadow: '0 4px 20px rgba(0,0,0,0.4)',
} as const;

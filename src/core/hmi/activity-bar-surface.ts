// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The surface of the left activity bar, shared by every bar that must look like it (Thomas 29.11.:
 * the bottom context toolbar is "the same design, only horizontal"). One source, so the two bars
 * cannot drift: same glass, same edge, same divider, same ink. No accent on the surface itself;
 * the accent belongs to an active button only (IconButton color="primary").
 */
import { uiBlur } from './rv-ui-blur';
import { INK_HIGH } from './shared-sx';

/** Background, blur and ink of the activity bar's glass. */
export const ACTIVITY_BAR_SURFACE_SX = {
  bgcolor: 'rgba(38,38,38,0.95)',
  backdropFilter: uiBlur(12),
  color: INK_HIGH,
} as const;

/** The 1 px edge the activity bar draws towards the viewport. */
export const ACTIVITY_BAR_EDGE = '1px solid rgba(255,255,255,0.08)';

/** Divider colour between button groups. */
export const ACTIVITY_BAR_DIVIDER = 'rgba(255,255,255,0.12)';

/** Gap between buttons (theme spacing units), the same along both axes. */
export const ACTIVITY_BAR_GAP = 0.25;

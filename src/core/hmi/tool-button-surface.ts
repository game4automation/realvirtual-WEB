// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { FLOATING_TOOL_CONTROL_SX, FLOATING_TOOL_SURFACE_SX, PANEL_SURFACE } from './shared-sx';

/** Shared surface for the left floating tools and stationary object actions. */
export const TOOL_BUTTON_SURFACE_PROPS = {
  elevation: 0,
  'data-ui-panel': true,
  'data-rv-tool-button-surface': true,
} as const;

export const TOOL_BUTTON_SURFACE_SX = {
  ...FLOATING_TOOL_SURFACE_SX,
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  gap: 0.25,
  p: 0.5,
  pointerEvents: 'auto',
  '& .MuiIconButton-root': FLOATING_TOOL_CONTROL_SX,
} as const;

/** Parameter panels retain the dark surface for text and values over bright geometry. */
export const TOOL_PANEL_SURFACE_SX = {
  ...TOOL_BUTTON_SURFACE_SX,
  backgroundColor: `${PANEL_SURFACE} !important`,
} as const;

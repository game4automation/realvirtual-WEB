// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createTheme, type Theme } from '@mui/material/styles';
import { ACCENT, CHIP_RADIUS, ERROR, FIELD_BORDER, OVERLAY_TOOL_SURFACE, PANEL_SURFACE, SECONDARY, SUCCESS, WARN } from './shared-sx';
import { isRecordingMode } from '../recording-mode';
import { MODAL_ZINDEX, TOOLTIP_ZINDEX } from './layout-constants';
import { MUI_BASE_FONT_SIZE, designTokenRootDefaults, muiFontSize } from './design-tokens';

/** plan-2240: no listener-opened MUI tooltips in recording mode. */
export const recordingTooltipDefaults = (on: boolean) =>
  (on ? { disableHoverListener: true, disableFocusListener: true, disableTouchListener: true } : {});

/**
 * Every MUI tooltip waits before it opens, also when the pointer moves on to the next tooltipped
 * element, and is not hoverable itself: sweeping over a list or a toolbar must not drag a pill
 * across the neighbouring rows. A tooltip that needs other timing sets it on its own.
 */
export const TOOLTIP_DEFAULTS = { enterDelay: 500, enterNextDelay: 300, disableInteractive: true } as const;

/** Create a branded theme with custom primary/secondary colors. */
export function createBrandedTheme(primary?: string, secondary?: string): Theme {
  return createTheme({
    ...rvDarkTheme,
    palette: {
      ...rvDarkTheme.palette,
      ...(primary && { primary: { main: primary } }),
      ...(secondary && { secondary: { main: secondary } }),
    },
  });
}

export const rvDarkTheme = createTheme({
  palette: {
    mode: 'dark',
    // One hex source: the values live in shared-sx.ts (plan-510).
    primary:    { main: ACCENT },
    secondary:  { main: SECONDARY },
    success:    { main: SUCCESS },
    warning:    { main: WARN },
    error:      { main: ERROR },
    background: {
      default: 'rgba(0, 0, 0, 0)',
      // Brightest of three tiers — the glassy default for everything FLOATING
      // over the 3D viewport (KPI cards, message tiles, search bar, floating
      // toolbar, view controls…). Text-heavy windows and parameter panels use
      // PANEL_SURFACE. Lower opacity + lighter base = brighter glass.
      paper: OVERLAY_TOOL_SURFACE,
    },
  },
  typography: {
    fontFamily: '"Inter", "Roboto", "Arial", sans-serif',
    // The numeric base stays 13 (MUI derives every other size from it); the
    // variant sizes below read CSS variables whose fallback is MUI's own rem
    // expression for this base, i.e. today's size (plan-2700 A1, design-tokens.ts).
    fontSize: MUI_BASE_FONT_SIZE,
    body1: { fontSize: muiFontSize('body1') },
    body2: { fontSize: muiFontSize('body2') },
    subtitle2: { fontSize: muiFontSize('subtitle2') },
    caption: { fontSize: muiFontSize('caption') },
    button: { fontSize: muiFontSize('button') },
  },
  shape: {
    borderRadius: 4,
  },
  // z bands (plan-2578, layout-constants.ts): MUI's 1300 put dialogs, menus and
  // popovers below floating windows (1500+) and the full-screen overlays (10000+).
  zIndex: { modal: MODAL_ZINDEX, tooltip: TOOLTIP_ZINDEX },
  components: {
    MuiTooltip: { defaultProps: { ...TOOLTIP_DEFAULTS, ...recordingTooltipDefaults(isRecordingMode()) } },
    MuiCssBaseline: {
      styleOverrides: {
        // Design-token defaults (plan-2700): today's values; the var() fallbacks repeat them.
        ':root': designTokenRootDefaults(),
        body: { backgroundColor: 'transparent' },
        // Keyboard navigation needs a visible focus ring on every interactive
        // element; MUI's ripple-based focus is invisible on glass surfaces.
        // :focus-visible keeps pointer clicks ring-free.
        ':focus-visible': {
          outline: `2px solid ${ACCENT}`,
          outlineOffset: '1px',
        },
        // Increase base font size on touch devices so UI is readable on phones
        '@media (hover: none) and (pointer: coarse)': {
          html: { fontSize: '16px' },
        },
      },
    },
    MuiPaper: {
      defaultProps: { elevation: 0 },
      styleOverrides: {
        root: {
          // Base radius × the live `--rv-ui-blur-scale` factor (rv-ui-blur.ts).
          // At the default factor 1 this resolves to exactly the 16px radius this
          // rule always had, i.e. the pre-plan-344 look; the `Fast` visual preset
          // sets 0.25, which lands it on a quarter of that. The factor lives on
          // `document.documentElement`, so portalled Papers (Dialog / Menu /
          // Popover in document.body) inherit it too.
          backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))',
          backgroundImage: 'none !important',
          backgroundColor: `${OVERLAY_TOOL_SURFACE} !important`,
          // Reduce blur on touch devices for GPU performance. This is a lower
          // BASE radius, not a bypass — it scales with the same factor.
          '@media (hover: none) and (pointer: coarse)': {
            backdropFilter: 'blur(calc(8px * var(--rv-ui-blur-scale, 1)))',
          },
        },
      },
    },
    MuiDialog: {
      styleOverrides: {
        paper: {
          // Depth comes from the three glass tiers, never from shadows —
          // without this, MUI's default elevation-24 dialog shadow leaks
          // through the elevation-0 Paper override. A hairline border keeps
          // the dialog separated from the scene behind the glass.
          boxShadow: 'none',
          border: '1px solid rgba(255,255,255,0.08)',
          '&&': { backgroundColor: `${PANEL_SURFACE} !important` },
        },
      },
    },
    MuiButtonBase: {
      styleOverrides: {
        root: {
          // ButtonBase resets `outline: 0` with the same specificity as the
          // global :focus-visible rule — restore the ring where it matters most.
          '&:focus-visible': {
            outline: `2px solid ${ACCENT}`,
            outlineOffset: '1px',
          },
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: {
          // Squared chips everywhere — MUI's fully-rounded pill reads as a
          // consumer tag; the crisp corner keeps every chip in the HMI one
          // family (see CHIP_RADIUS in shared-sx.ts).
          borderRadius: CHIP_RADIUS,
        },
      },
    },
    MuiIconButton: {
      styleOverrides: {
        root: {
          borderRadius: 4,
          // Touch-friendly targets on coarse-pointer devices (Apple HIG: 44px)
          '@media (pointer: coarse)': {
            minWidth: 44,
            minHeight: 44,
          },
        },
      },
    },
    MuiButton: {
      styleOverrides: {
        root: {
          '@media (pointer: coarse)': {
            minHeight: 44,
          },
        },
        // Button's own small/large sizes (pxToRem(13)/(15)) through variables (plan-2700).
        sizeSmall: { fontSize: muiFontSize('button-sm') },
        sizeLarge: { fontSize: muiFontSize('button-lg') },
      },
    },
  },
});

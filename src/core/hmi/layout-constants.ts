// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage } from '../rv-safe-storage';

/** Shared layout constants — kept dependency-free to avoid circular imports. */

/** Height of the bottom bar area (search + padding) for layout calculations. */
export const BOTTOM_BAR_HEIGHT = 52;

/** Width of the left activity bar (VSCode-style vertical icon strip).
 *  Sized to match the floating overlay ButtonPanel (medium IconButtons, 38px,
 *  inside a 4px-padded Paper → 46px) so the outer and overlay toolbars align. */
export const ACTIVITY_BAR_WIDTH = 46;

/** Height of the optional top title bar (shown only when branding.titleBar is set).
 *  Top-anchored chrome and the 3D canvas are pushed down by this amount when active. */
export const TITLE_BAR_HEIGHT = 40;

/** Small top gap for floating viewport clusters (mode/sim switcher, camera/view
 *  controls, KPI bar). There is no top app bar anymore — they float at the top. */
export const FLOATING_TOP_MARGIN = 8;

/** Top of left-docked windows — flush to the very top (the activity bar and
 *  docked windows run full height now that the top app bar is gone). */
export const LEFT_PANEL_TOP = 0;

/** Left of left-docked windows — flush against the activity bar (edge-to-edge). */
export const LEFT_PANEL_LEFT = ACTIVITY_BAR_WIDTH;

/** Bottom of left-docked windows — flush to the viewport bottom (edge-to-edge). */
export const LEFT_PANEL_BOTTOM = 0;

/** Z-index for left-side panels (desktop). */
export const LEFT_PANEL_ZINDEX = 1200;

/**
 * Z-index for left-side panels on mobile.
 * Higher than TopBar buttons (9001), BottomBar (1201), ButtonPanel/LogoBadge (1210),
 * so mobile panels fully overlay the entire viewport. The panel header's own close
 * button keeps it dismissable.
 */
export const LEFT_PANEL_MOBILE_ZINDEX = 10000;

/**
 * Z-index of the full-screen Projects dashboard (plan-372 §2.14).
 *
 * It covers the viewport and every docked panel, so it must sit above the
 * mobile panel layer — otherwise a left panel left open before the dashboard
 * was invoked would punch through it. It deliberately stays *below*
 * {@link MOBILE_CHROME_ZINDEX}: the mobile ActivityBar pill is the only way
 * back out on a phone, so it has to remain reachable.
 */
export const PROJECTS_DASHBOARD_ZINDEX = 10500;

/**
 * Z-index of the mobile chrome that must stay usable above the dashboard —
 * today the ActivityBar pill. Being trapped in a full-screen overlay with no
 * visible exit is the failure this constant exists to prevent.
 */
export const MOBILE_CHROME_ZINDEX = 10600;

/**
 * z bands of the window concept (plan-2578, ui-surfaces W8) — ONE place.
 * Visible order and Escape order are the same: docked (LEFT_PANEL_ZINDEX) <
 * floating < overlays (Welcome, Projects, mobile chrome) < modal < tooltip.
 *
 * Floating windows get `min + their place in the z order` from `window-stack.ts`,
 * which renormalises on every change, so a band never overflows. On mobile the
 * band sits above the full-screen mobile left panels (LEFT_PANEL_MOBILE_ZINDEX)
 * and below the Projects dashboard; a viewport change moves every open window
 * into the other band in the same order.
 *
 * These z values order surfaces INSIDE one stacking context (Codex re-check
 * N1): the HMI shell is its own context at {@link HMI_SHELL_ZINDEX}; surfaces
 * portalled to `document.body` compare against the shell as a whole.
 */
export const FLOATING_BAND_DESKTOP = { min: 1500, max: 1899 } as const;
/**
 * z of the HMI shell (`HMIShell`, `position: fixed`) — a stacking context of its
 * own. Every z of a surface rendered INSIDE the shell (floating band, Projects
 * dashboard, overlay slot, anchored popover) orders it only against the other
 * shell surfaces; against a portal to `document.body` (MUI modals, menus and
 * Poppers, the PDF viewer, the demo Welcome) the whole shell paints at this one
 * z. `window-stack.ts` ranks Escape in this model (entry `context`).
 */
export const HMI_SHELL_ZINDEX = 1000;
/** Body-level notices paint below the shell, so no HMI window or control is covered. */
export const CONSENT_NOTICE_ZINDEX = HMI_SHELL_ZINDEX - 1;
export const FLOATING_BAND_MOBILE = { min: 10100, max: 10499 } as const;
/**
 * Surfaces outside the bands, each painted at ONE z that is also its place in
 * the Escape order (window-stack `layer`, Codex P2-4): the surface reads its z
 * from here, so its paint layer and its Escape rank cannot drift apart.
 * Desktop: anchored popover and hover menu below the floating band, the snap
 * picker above it; on mobile all three sit below the mobile floating band.
 * Connect notices sit below the Projects dashboard. (Set Position, once z 2000
 * here, is a floating window since plan-2578 P3.) All four paint inside the HMI
 * shell (window-stack context `'shell'`).
 */
export const ANCHORED_POPOVER_ZINDEX = 1250;
export const HOVER_MENU_ZINDEX = 1300;
export const SNAP_PICKER_ZINDEX = 2500;
export const CONNECT_NOTICE_ZINDEX = 9400;
/**
 * The demo Welcome window — an overlay (W1 named exception): above every
 * floating band, so its paint layer matches its Escape rank (overlay before
 * window, W8). It painted at 1290, beneath desktop floating windows, while
 * Escape closed it first (Codex P2-4). It is portalled to `document.body`
 * (window-stack context `'body'`), so it paints above the whole HMI shell.
 */
export const WELCOME_OVERLAY_ZINDEX = PROJECTS_DASHBOARD_ZINDEX + 1;
/** MUI `theme.zIndex.modal`: dialogs, menus, popovers and selects above every window and overlay (portalled: `'body'`). */
export const MODAL_ZINDEX = 10700;
/** MUI `theme.zIndex.tooltip`: above everything. */
export const TOOLTIP_ZINDEX = 10800;

/**
 * Height of a mobile bottom sheet, and the ceiling it may not pass.
 *
 * `dvh` rather than `vh`: on iOS Safari the URL bar makes `vh` overshoot the
 * visible viewport, which is precisely where a sheet anchored to the bottom
 * ends up half under the browser chrome. The ceiling keeps enough of the
 * surface behind it visible in landscape to prove the sheet is an overlay on
 * something and not a screen of its own.
 */
export const MOBILE_SHEET_HEIGHT = '55dvh';
export const MOBILE_SHEET_MAX_HEIGHT = '72dvh';

/** Default width of the Settings panel (nav column + the old 540 body); a stored width wins. */
export const SETTINGS_PANEL_WIDTH = 700;

/** Settings width from which nav and body sit side by side; below: drill-in list. */
export const SETTINGS_SPLIT_MIN_WIDTH = 600;

/** Width of the Settings navigation column. */
export const SETTINGS_NAV_WIDTH = 176;

/** Default width of the PropertyInspector panel (also the initial resizable width). */
export const INSPECTOR_PANEL_WIDTH = 320;

/** Min width the PropertyInspector can be resized to. */
export const INSPECTOR_MIN_WIDTH = 240;

/** Max width the PropertyInspector can be resized to. */
export const INSPECTOR_MAX_WIDTH = 640;

/** Width of the Machine Control panel. */
export const MACHINE_PANEL_WIDTH = 370;

/** Width of the Layout Planner library panel. */
export const LAYOUT_PANEL_WIDTH = 340;

/** Width of the Scene panel (scene browser + layout management). */
export const SCENE_PANEL_WIDTH = 340;

/** Width of the Order Manager panel. */
export const ORDER_PANEL_WIDTH = 320;

/** Width of the Annotations panel — shared by the panel itself and the
 *  ActivityBar toggle that registers the slot, so the reserved viewport inset
 *  always matches the width the panel actually renders with. */
export const ANNOTATION_PANEL_WIDTH = 280;

/** Default width of the editor's Kinematics window (right-docked, resizable). */
export const KINEMATICS_PANEL_WIDTH = 340;

/** Resize bounds for the Kinematics window. */
export const KINEMATICS_PANEL_MIN_WIDTH = 300;
export const KINEMATICS_PANEL_MAX_WIDTH = 560;

/** localStorage key for the user-resized Kinematics window width. */
export const LS_KEY_KINEMATICS_PANEL_WIDTH = 'rv-kinematics-panel-width';

/** Materials window — wider default than Quick Edit to fit the swatch grid. */
export const MATERIALS_PANEL_WIDTH = 360;
export const MATERIALS_PANEL_MIN_WIDTH = 300;
export const MATERIALS_PANEL_MAX_WIDTH = 560;
export const LS_KEY_MATERIALS_PANEL_WIDTH = 'rv-materials-panel-width';

export function getStoredMaterialsPanelWidth(): number {
  try {
    const raw = readLocalStorage(LS_KEY_MATERIALS_PANEL_WIDTH);
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n)) {
        return Math.max(MATERIALS_PANEL_MIN_WIDTH, Math.min(MATERIALS_PANEL_MAX_WIDTH, n));
      }
    }
  } catch { /* storage unavailable — fall through to the default */ }
  return MATERIALS_PANEL_WIDTH;
}

/** The Kinematics window width to use right now: the user's persisted resize
 *  (clamped to the bounds) or the default. Shared by the panel and its
 *  toolbar toggle so the viewport shift always matches the rendered width. */
export function getStoredKinematicsPanelWidth(): number {
  try {
    const raw = readLocalStorage(LS_KEY_KINEMATICS_PANEL_WIDTH);
    if (raw != null) {
      const n = Number(raw);
      if (!Number.isNaN(n))
        return Math.max(KINEMATICS_PANEL_MIN_WIDTH, Math.min(KINEMATICS_PANEL_MAX_WIDTH, n));
    }
  } catch { /* storage unavailable — fall through to default */ }
  return KINEMATICS_PANEL_WIDTH;
}

/** Default height of the kinematics list inside the Quick Edit window (plan-518). */
export const KINEMATICS_LIST_HEIGHT = 320;

/** Resize bounds for the kinematics list. The panel additionally clamps the
 *  shown height to what its scroll container can hold; MAX only guards
 *  against garbage in storage. */
export const KINEMATICS_LIST_MIN_HEIGHT = 120;
export const KINEMATICS_LIST_MAX_HEIGHT = 1200;

/** localStorage key for the user-resized kinematics list height. */
export const LS_KEY_KINEMATICS_LIST_HEIGHT = 'rv-kinematics-list-height';

/** The kinematics list height the user asked for: the persisted resize
 *  (clamped to the bounds) or the default. */
export function getStoredKinematicsListHeight(): number {
  try {
    const raw = readLocalStorage(LS_KEY_KINEMATICS_LIST_HEIGHT);
    if (raw != null) {
      const n = Number(raw);
      if (Number.isFinite(n))
        return Math.max(KINEMATICS_LIST_MIN_HEIGHT, Math.min(KINEMATICS_LIST_MAX_HEIGHT, n));
    }
  } catch { /* storage unavailable — fall through to default */ }
  return KINEMATICS_LIST_HEIGHT;
}

/** Default height of the groups list inside the Quick Edit window (plan-760). */
export const GROUPS_LIST_HEIGHT = 240;

/** Resize bounds for the groups list — same role as the kinematics bounds:
 *  the panel clamps the shown height to its scroll container, MAX only guards
 *  against garbage in storage. */
export const GROUPS_LIST_MIN_HEIGHT = 120;
export const GROUPS_LIST_MAX_HEIGHT = 1200;

/** localStorage key for the user-resized groups list height. */
export const LS_KEY_GROUPS_LIST_HEIGHT = 'rv-groups-list-height';

/** The groups list height the user asked for: the persisted resize (clamped
 *  to the bounds) or the default. */
export function getStoredGroupsListHeight(): number {
  try {
    const raw = readLocalStorage(LS_KEY_GROUPS_LIST_HEIGHT);
    if (raw != null) {
      const n = Number(raw);
      if (Number.isFinite(n))
        return Math.max(GROUPS_LIST_MIN_HEIGHT, Math.min(GROUPS_LIST_MAX_HEIGHT, n));
    }
  } catch { /* storage unavailable — fall through to default */ }
  return GROUPS_LIST_HEIGHT;
}

/** Default width of the CONNECT panel (resizable — see getStoredConnectPanelWidth). */
export const CONNECT_PANEL_WIDTH = 360;

/** Resize bounds for the CONNECT panel (LeftPanel resizable range, hierarchy-browser convention). */
export const CONNECT_PANEL_MIN_WIDTH = 280;
export const CONNECT_PANEL_MAX_WIDTH = 640;

/** localStorage key for the user-resized CONNECT panel width. */
export const LS_KEY_CONNECT_PANEL_WIDTH = 'rv-connect-panel-width';

/**
 * The CONNECT panel width to use right now: the user's persisted resize (clamped to the bounds)
 * or the default. Shared by the panel itself and by connect-plugin's open/toggle call so the
 * viewport shift (LeftPanelManager) always matches the rendered width.
 */
export function getStoredConnectPanelWidth(): number {
  try {
    const raw = readLocalStorage(LS_KEY_CONNECT_PANEL_WIDTH);
    if (raw != null) {
      const n = Number(raw);
      if (!Number.isNaN(n))
        return Math.max(CONNECT_PANEL_MIN_WIDTH, Math.min(CONNECT_PANEL_MAX_WIDTH, n));
    }
  } catch { /* storage unavailable — fall through to default */ }
  return CONNECT_PANEL_WIDTH;
}

// ── Property-Inspector row layout ───────────────────────────────────────────
// Shared dimensions for the uniform `label → field` grid used by every
// inspector row (see rv-inspector-row.tsx). A scalar row is a 4-track grid:
//   [dot gutter] [label ≤40%] [flexible gap] [field ≤50%]
// so the label hugs the left, the field hugs the right, and both columns line
// up across every row regardless of label length.

/** Default width of the leading gutter holding the override/reset dot. */
export const INSPECTOR_DOT_GUTTER = 14;
export const inspectorGutterWidth = `var(--rv-inspector-gutter, ${INSPECTOR_DOT_GUTTER}px)`;

/** Max width of the label column (CSS %, relative to the inspector content box). */
export const INSPECTOR_LABEL_MAX = '40%';

/** Max width of the scalar field column (CSS %). */
export const INSPECTOR_FIELD_MAX = '50%';

/** Floor (px) so the field column stays usable on a 240px-wide panel. */
export const INSPECTOR_FIELD_MIN = 72;

/** Gap (px) between the grid tracks. */
export const INSPECTOR_ROW_GAP = 4;


/** Inspector-only dimensions; shared rows elsewhere retain their legacy grid. */
export const INSPECTOR_LABEL_COL = 112;
export const INSPECTOR_LABEL_COL_MIN = 96;
export const INSPECTOR_LABEL_COL_MAX = 160;
export const INSPECTOR_LABEL_REFERENCE_WIDTH = 320;
export const INSPECTOR_SCALAR_MAX = 240;
export const INSPECTOR_LABEL_LINES = 2;
export function inspectorLabelColumn(width: number): number {
  return Math.max(INSPECTOR_LABEL_COL_MIN, Math.min(INSPECTOR_LABEL_COL_MAX,
    width * INSPECTOR_LABEL_COL / INSPECTOR_LABEL_REFERENCE_WIDTH));
}

// On a phone the receiver menu sits above the 88px view cube and its 30px label.
export const MOBILE_CUBE_TOP = 56;
export const MOBILE_OPERATOR_TOP = MOBILE_CUBE_TOP + 88 + 30 + 8;

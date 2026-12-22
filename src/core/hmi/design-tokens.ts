// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Design tokens as CSS custom properties (plan-2700 P1).
 *
 * The type scale of the HMI is a set of CSS variables on `:root`. Every token
 * resolves to `var(--rv-…, <today's value>)`, so without an override the page
 * renders exactly as before (the fallback carries the value, the `:root` block
 * repeats it). A dev-server tool may set the variables on
 * `document.documentElement` to preview another scale live; nothing in a build
 * sets them.
 *
 * Two families, never sharing a variable (plan-2700 A1, review R1/4):
 *  - `--rv-fs-*` — the inspector scale `FS` in px (shared-sx.ts).
 *  - `--rv-mui-*` — the MUI typography variants. Their fallback is MUI's own
 *    `rem` expression for the numeric base `typography.fontSize: 13`, so they
 *    keep scaling with the root font size (touch: 16 px root) exactly as today
 *    (review R2/3). Pixel values are test expectations only.
 *
 * Colours stay JS constants (MUI's alpha()/darken() compute with them, A2).
 */

/** The inspector type scale in px — the numbers, for code that needs a number. */
export const FS_PX = { micro: 10, label: 11, body: 12, title: 14 } as const;
export type FsToken = keyof typeof FS_PX;

/** CSS variable name of each `FS` step. */
export const FS_VAR: { readonly [K in FsToken]: `--rv-fs-${K}` } = {
  micro: '--rv-fs-micro',
  label: '--rv-fs-label',
  body: '--rv-fs-body',
  title: '--rv-fs-title',
};

/** `var(--rv-fs-<step>, <px>px)` — what an `sx`/`style` `fontSize` receives. */
const fsVar = <K extends FsToken>(k: K) => `var(${FS_VAR[k]}, ${FS_PX[k]}px)` as const;

/** The inspector type scale as CSS values (a `string` per step, see FS in shared-sx.ts). */
export const FS_CSS = {
  micro: fsVar('micro'),
  label: fsVar('label'),
  body: fsVar('body'),
  title: fsVar('title'),
} as const;

/** MUI's numeric base size (theme.ts `typography.fontSize`); unchanged by plan-2700. */
export const MUI_BASE_FONT_SIZE = 13;
/** MUI's assumed html font size (`typography.htmlFontSize` default). */
export const MUI_HTML_FONT_SIZE = 16;

/** MUI's pxToRem for our base — the same arithmetic as createTypography (no rounding). */
export function muiPxToRem(px: number): string {
  return `${(px / MUI_HTML_FONT_SIZE) * (MUI_BASE_FONT_SIZE / 14)}rem`;
}

/**
 * The MUI sizes a variant may change, with the MUI "px" input of each
 * (createTypography's variant table, Button's size variants).
 */
export const MUI_SIZE_PX = {
  body1: 16,
  body2: 14,
  subtitle2: 14,
  caption: 12,
  button: 14,
  'button-sm': 13,
  'button-lg': 15,
} as const;
export type MuiSizeToken = keyof typeof MUI_SIZE_PX;

/** CSS variable name of each MUI size. */
export const MUI_VAR = Object.fromEntries(
  Object.keys(MUI_SIZE_PX).map((k) => [k, `--rv-mui-${k}`]),
) as { readonly [K in MuiSizeToken]: `--rv-mui-${K}` };

/** `var(--rv-mui-<size>, <MUI rem>)` for the theme. */
export function muiFontSize(k: MuiSizeToken): string {
  return `var(${MUI_VAR[k]}, ${muiPxToRem(MUI_SIZE_PX[k])})`;
}

/**
 * The `:root` defaults (today's values), applied through the theme's
 * `MuiCssBaseline` overrides. The `var()` fallbacks carry the same values, so a
 * surface outside the CssBaseline tree renders identically.
 */
export function designTokenRootDefaults(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(FS_PX) as FsToken[]) out[FS_VAR[k]] = `${FS_PX[k]}px`;
  for (const k of Object.keys(MUI_SIZE_PX) as MuiSizeToken[]) out[MUI_VAR[k]] = muiPxToRem(MUI_SIZE_PX[k]);
  return out;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2700 P1 — design tokens as CSS variables.
 *
 * Every FS step is `var(--rv-fs-<step>, <today's px>)`, the `:root` defaults
 * equal FS_PX, and the MUI variant sizes read `--rv-mui-*` variables whose
 * fallback is exactly MUI's own rem expression for the unchanged base 13 — so
 * without an override every size is what it was (pixel equality is proven in
 * the browser by design-tokens-pixel.browser.test.tsx).
 */
import { describe, expect, it } from 'vitest';
import { createTheme } from '@mui/material/styles';
import { FS, FS_PX } from '../src/core/hmi/shared-sx';
import {
  FS_VAR, MUI_SIZE_PX, MUI_VAR, designTokenRootDefaults, muiFontSize, muiPxToRem,
} from '../src/core/hmi/design-tokens';
import { rvDarkTheme } from '../src/core/hmi/theme';

/** Today's scale, written out (the numbers before plan-2700). */
const TODAY_PX = { micro: 10, label: 11, body: 12, title: 14 } as const;

describe('FS as CSS variables (plan-2700 F1)', () => {
  it('FS_PX keeps the numbers of today', () => {
    expect(FS_PX).toEqual(TODAY_PX);
  });

  it.each(Object.keys(TODAY_PX) as (keyof typeof TODAY_PX)[])('FS.%s is var(--rv-fs-…, <today px>)', (k) => {
    expect(FS[k]).toBe(`var(--rv-fs-${k}, ${TODAY_PX[k]}px)`);
    expect(FS_VAR[k]).toBe(`--rv-fs-${k}`);
  });

  it('the :root defaults equal FS_PX', () => {
    const root = designTokenRootDefaults();
    for (const k of Object.keys(FS_PX) as (keyof typeof FS_PX)[]) expect(root[FS_VAR[k]]).toBe(`${FS_PX[k]}px`);
  });

  it('the theme applies the :root defaults through MuiCssBaseline', () => {
    const overrides = rvDarkTheme.components?.MuiCssBaseline?.styleOverrides as Record<string, unknown>;
    expect(overrides[':root']).toEqual(designTokenRootDefaults());
  });
});

describe('MUI typography through variables (plan-2700 F2, A1)', () => {
  // A plain theme with the same numeric base: the reference MUI computes itself.
  const plain = createTheme({ typography: { fontFamily: '"Inter", "Roboto", "Arial", sans-serif', fontSize: 13 } });

  it('the numeric base stays 13', () => {
    expect(rvDarkTheme.typography.fontSize).toBe(13);
  });

  it('muiPxToRem is MUI pxToRem for base 13, unrounded', () => {
    for (const px of [11, 12, 13, 14, 15, 16]) expect(muiPxToRem(px)).toBe(plain.typography.pxToRem(px));
  });

  it.each(['body1', 'body2', 'subtitle2', 'caption', 'button'] as const)('%s fontSize = var(--rv-mui-…, MUI rem of today)', (v) => {
    expect(rvDarkTheme.typography[v].fontSize).toBe(`var(--rv-mui-${v}, ${plain.typography[v].fontSize})`);
    expect(rvDarkTheme.typography[v].fontSize).toBe(muiFontSize(v));
    // Weight and line height are untouched.
    expect(rvDarkTheme.typography[v].lineHeight).toBe(plain.typography[v].lineHeight);
    expect(rvDarkTheme.typography[v].fontWeight).toBe(plain.typography[v].fontWeight);
  });

  it('Button small / large read their own variables with pxToRem(13) / pxToRem(15) as fallback', () => {
    const o = rvDarkTheme.components?.MuiButton?.styleOverrides as Record<string, { fontSize?: string }>;
    expect(o.sizeSmall.fontSize).toBe(`var(${MUI_VAR['button-sm']}, ${plain.typography.pxToRem(13)})`);
    expect(o.sizeLarge.fontSize).toBe(`var(${MUI_VAR['button-lg']}, ${plain.typography.pxToRem(15)})`);
  });

  it('the :root defaults of the MUI sizes are the rem expressions, never px (rem scaling, review R2/3)', () => {
    const root = designTokenRootDefaults();
    for (const k of Object.keys(MUI_SIZE_PX) as (keyof typeof MUI_SIZE_PX)[]) {
      expect(root[MUI_VAR[k]]).toBe(plain.typography.pxToRem(MUI_SIZE_PX[k]));
      expect(root[MUI_VAR[k]]).toMatch(/rem$/);
    }
  });

  it('FS and MUI never share a variable', () => {
    const fs = new Set(Object.values(FS_VAR));
    for (const v of Object.values(MUI_VAR)) expect(fs.has(v as never)).toBe(false);
  });
});

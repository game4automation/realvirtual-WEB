// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2700 P1 — pixel equality of the design-token variables in Chromium.
 *
 * Without a variant every computed size equals the mapping table measured
 * before the change (font-size, line-height, control height) — and equals
 * what a plain MUI theme with the same numeric base renders side by side, so
 * "no visible change" is proven against MUI itself, not only against numbers.
 * The MUI sizes stay rem (they scale with the root font size, review R2/3);
 * FS stays px. Setting a variable changes exactly its value.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { cleanup, render, screen } from '@testing-library/react';
import { Box, Button, CssBaseline, Dialog, Typography } from '@mui/material';
import { ThemeProvider, createTheme, type Theme } from '@mui/material/styles';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { FS, FS_PX } from '../../src/core/hmi/shared-sx';
import { InspectorSubheader } from '../../src/core/hmi/rv-inspector-blocks';

/** The mapping table (plan-2700 P1 step 1): today's computed px at a 16 px root. */
const MUI_PX_16 = {
  body1: 16 * 13 / 14,     // 0.928571rem = 14.857
  body2: 13,
  subtitle2: 13,
  caption: 12 * 13 / 14,   // 11.143
  button: 13,
  'button-sm': 13 * 13 / 14, // 12.071
  'button-lg': 15 * 13 / 14, // 13.929
} as const;
const LINE_HEIGHT = { body1: 1.5, body2: 1.43, subtitle2: 1.57, caption: 1.66, button: 1.75 } as const;

const plain = createTheme({ typography: { fontFamily: '"Inter", "Roboto", "Arial", sans-serif', fontSize: 13 } });
const px = (v: string) => parseFloat(v);
const cs = (el: Element) => getComputedStyle(el);

function Samples({ prefix }: { prefix: string }) {
  return (
    <Box>
      {(['body1', 'body2', 'subtitle2', 'caption'] as const).map((v) => (
        <Typography key={v} variant={v} data-testid={`${prefix}-${v}`}>Sample</Typography>
      ))}
      <Button size="small" variant="outlined" data-testid={`${prefix}-button-sm`}>Small</Button>
      <Button size="medium" variant="outlined" data-testid={`${prefix}-button`}>Medium</Button>
      <Button size="large" variant="contained" data-testid={`${prefix}-button-lg`}>Large</Button>
      <Button size="small" variant="text" data-testid={`${prefix}-button-sm-text`}>Small text</Button>
    </Box>
  );
}

function renderBoth(): void {
  render(
    <>
      <ThemeProvider theme={rvDarkTheme}>
        <CssBaseline />
        <Samples prefix="rv" />
        <InspectorSubheader>Parameters</InspectorSubheader>
        {(Object.keys(FS_PX) as (keyof typeof FS_PX)[]).map((k) => (
          <Box key={k} data-testid={`fs-${k}`} sx={{ fontSize: FS[k] }}>fs</Box>
        ))}
        {/* An inline `style` site (as in the private plugins): the var() string works there too. */}
        <span data-testid="fs-inline" style={{ fontSize: FS.label }}>inline</span>
        <Dialog open><Typography variant="body2" data-testid="rv-dialog-body2">In a portal</Typography></Dialog>
      </ThemeProvider>
      <ThemeProvider theme={plain as Theme}>
        <Samples prefix="plain" />
      </ThemeProvider>
    </>,
  );
}

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty('font-size');
  for (const p of ['--rv-fs-label', '--rv-mui-body1', '--rv-mui-button-sm']) document.documentElement.style.removeProperty(p);
});

describe('design tokens are pixel-identical without a variant (plan-2700 P1)', () => {
  it('FS steps compute to 10 / 11 / 12 / 14 px, also inline and on the inspector subheader', () => {
    renderBoth();
    for (const k of Object.keys(FS_PX) as (keyof typeof FS_PX)[]) {
      expect(cs(screen.getByTestId(`fs-${k}`)).fontSize, k).toBe(`${FS_PX[k]}px`);
    }
    expect(cs(screen.getByTestId('fs-inline')).fontSize).toBe('11px');
    expect(cs(screen.getByText('Parameters')).fontSize).toBe('10px');
  });

  it('the :root block carries the defaults', () => {
    renderBoth();
    const root = cs(document.documentElement);
    expect(root.getPropertyValue('--rv-fs-body').trim()).toBe('12px');
    expect(root.getPropertyValue('--rv-mui-body1').trim()).toMatch(/^0\.928571\d*rem$/);
  });

  it('MUI variants and button sizes equal the mapping table and a plain MUI theme', () => {
    renderBoth();
    const ids = ['body1', 'body2', 'subtitle2', 'caption', 'button-sm', 'button', 'button-lg', 'button-sm-text'];
    for (const id of ids) {
      const a = cs(screen.getByTestId(`rv-${id}`)), b = cs(screen.getByTestId(`plain-${id}`));
      expect(a.fontSize, id).toBe(b.fontSize);
      expect(a.lineHeight, id).toBe(b.lineHeight);
      expect(screen.getByTestId(`rv-${id}`).getBoundingClientRect().height, id)
        .toBeCloseTo(screen.getByTestId(`plain-${id}`).getBoundingClientRect().height, 3);
      const key = (id === 'button-sm-text' ? 'button-sm' : id) as keyof typeof MUI_PX_16;
      expect(px(a.fontSize), id).toBeCloseTo(MUI_PX_16[key], 2);
    }
    for (const v of Object.keys(LINE_HEIGHT) as (keyof typeof LINE_HEIGHT)[]) {
      const id = v === 'button' ? 'button' : v;
      expect(px(cs(screen.getByTestId(`rv-${id}`)).lineHeight), v).toBeCloseTo(MUI_PX_16[v] * LINE_HEIGHT[v], 1);
    }
    expect(px(cs(screen.getByTestId('rv-dialog-body2')).fontSize)).toBeCloseTo(13, 2);
  });

  it('MUI sizes follow the root font size (rem), FS stays px', () => {
    document.documentElement.style.fontSize = '20px';
    renderBoth();
    expect(px(cs(screen.getByTestId('rv-body1')).fontSize)).toBeCloseTo(20 * 13 / 14, 2);
    expect(cs(screen.getByTestId('rv-body1')).fontSize).toBe(cs(screen.getByTestId('plain-body1')).fontSize);
    expect(cs(screen.getByTestId('rv-button-sm')).fontSize).toBe(cs(screen.getByTestId('plain-button-sm')).fontSize);
    expect(cs(screen.getByTestId('fs-body')).fontSize).toBe('12px');
  });

  it('setting a variable changes exactly its value', () => {
    renderBoth();
    const root = document.documentElement.style;
    root.setProperty('--rv-fs-label', '13px');
    root.setProperty('--rv-mui-body1', '20px');
    root.setProperty('--rv-mui-button-sm', '15px');
    expect(cs(screen.getByTestId('fs-label')).fontSize).toBe('13px');
    expect(cs(screen.getByTestId('fs-inline')).fontSize).toBe('13px');
    expect(cs(screen.getByTestId('fs-body')).fontSize).toBe('12px');
    expect(cs(screen.getByTestId('rv-body1')).fontSize).toBe('20px');
    expect(cs(screen.getByTestId('rv-button-sm')).fontSize).toBe('15px');
    expect(cs(screen.getByTestId('rv-button-sm-text')).fontSize).toBe('15px');
    expect(px(cs(screen.getByTestId('rv-body2')).fontSize)).toBeCloseTo(13, 2);
    // The plain theme has no variables: unaffected.
    expect(px(cs(screen.getByTestId('plain-body1')).fontSize)).toBeCloseTo(MUI_PX_16.body1, 2);
  });
});

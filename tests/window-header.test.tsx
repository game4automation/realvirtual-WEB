// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.6 — WindowHeader, the one title row of FloatingPanel and LeftPanel
 * (contract ui-surfaces W1/W12, DESIGN.md "Title" token 600 / 14px / 1.4).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { WindowHeader } from '../src/core/hmi/WindowHeader';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { LeftPanel } from '../src/core/hmi/LeftPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack } from '../src/core/hmi/window-stack';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

// LeftPanel reads the viewport insets (left-panel manager, editor state) through the viewer context.
const viewer = { leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined } as unknown as RVViewer;

const wrap = (node: React.ReactNode) => render(
  <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>{node}</RVViewerProvider></ThemeProvider>,
);

afterEach(() => { cleanup(); _resetWindowStack(); localStorage.clear(); });

describe('WindowHeader (plan-2578)', () => {
  it('one X labelled "Close" that calls onClose; no X without onClose (W5/W12)', () => {
    const onClose = vi.fn();
    const { rerender } = wrap(<WindowHeader title="Hierarchy" onClose={onClose} />);
    const x = screen.getAllByRole('button', { name: 'Close' });
    expect(x).toHaveLength(1);
    fireEvent.click(x[0]);
    expect(onClose).toHaveBeenCalledOnce();
    rerender(
      <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><WindowHeader title="Operator panel" /></RVViewerProvider></ThemeProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });

  it('a string title uses the DESIGN.md Title token: 600, 14px, line height 1.4, text.primary', () => {
    wrap(<WindowHeader title="Statistics" onClose={() => {}} />);
    const title = screen.getByText('Statistics');
    const style = getComputedStyle(title);
    expect(style.fontWeight).toBe('600');
    expect(style.fontSize).toBe('14px');
    // Unitless token 1.4: Chromium resolves it to px (14px x 1.4 = 19.6px), so compare the ratio.
    expect(style.lineHeight.endsWith('px') ? parseFloat(style.lineHeight) / parseFloat(style.fontSize) : Number(style.lineHeight)).toBeCloseTo(1.4, 6);
    // text.primary of the dark theme (#fff), not the old blue default of the floating title.
    expect(style.color).toBe('rgb(255, 255, 255)');
    expect(title.getAttribute('title')).toBe('Statistics');
  });

  it('titleColor stays an explicit override for callers that set one', () => {
    wrap(<WindowHeader title="Drive chart" titleColor="rgb(79, 195, 247)" />);
    expect(getComputedStyle(screen.getByText('Drive chart')).color).toBe('rgb(79, 195, 247)');
  });

  it('renders toolbar, actions and a non-string title in their slots, actions before the X', () => {
    wrap(
      <WindowHeader
        title={<span data-testid="custom-title">Custom</span>}
        toolbar={<button type="button">Filter</button>}
        actions={<button type="button">Maximize</button>}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId('custom-title')).toBeTruthy();
    const names = screen.getAllByRole('button').map((b) => b.textContent || b.getAttribute('aria-label'));
    expect(names).toEqual(['Filter', 'Maximize', 'Close']);
  });

  it('FloatingPanel and LeftPanel both carry it: exactly one "Close" each, no legacy labels', () => {
    wrap(
      <>
        <FloatingPanel open title="Chart" panelId="header-test-chart" onClose={() => {}} anchorToClick={false} persistGeometry={false}>
          <div>chart</div>
        </FloatingPanel>
        <LeftPanel title="Library" onClose={() => {}}><div>library</div></LeftPanel>
      </>,
    );
    expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    for (const legacy of ['Close window', 'Close panel']) expect(screen.queryByLabelText(legacy)).toBeNull();
    expect(document.querySelectorAll('[data-window-header]')).toHaveLength(2);
    expect(getComputedStyle(screen.getByText('Chart')).fontSize).toBe('14px');
    expect(getComputedStyle(screen.getByText('Library')).fontSize).toBe('14px');
  });

  it('a FloatingPanel that cannot close shows no X (ControlWindow, W5)', () => {
    wrap(
      <FloatingPanel open closable={false} title="Operator" panelId="header-test-operator" anchorToClick={false} persistGeometry={false}>
        <div>plate</div>
      </FloatingPanel>,
    );
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });
});

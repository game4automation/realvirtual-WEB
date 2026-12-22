// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 §9 — layout of AddActionButton in real Chromium with the viewer's theme
 * and font (measurement rule of inspector-action-layout.browser.test.tsx):
 *
 *  - in a 320 px inspector column and 280 / 360 px CONNECT widths the button's centre
 *    is the container's centre (±1 px), it sits on ONE line and nothing overflows;
 *  - the frame is visible: computed border width > 0 in the accent colour;
 *  - a panel footer (LeftPanel) stays visible while its list is scrolled.
 */

import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { cleanup, render, screen } from '@testing-library/react';
import { CssBaseline } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactNode } from 'react';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { AddActionButton } from '../../src/core/hmi/rv-add-action-button';
import { LeftPanel } from '../../src/core/hmi/LeftPanel';
import { ACCENT } from '../../src/core/hmi/shared-sx';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import type { RVViewer } from '../../src/core/rv-viewer';

afterEach(cleanup);

function mount(ui: ReactNode) {
  return render(<ThemeProvider theme={rvDarkTheme}><CssBaseline />{ui}</ThemeProvider>);
}

/** `#4fc3f7` → `rgb(79, 195, 247)` for computed-style comparison. */
function rgbOf(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

describe('AddActionButton layout (plan-2701)', () => {
  it.each([320, 280, 360])('is centred, on one line and framed at %i px', async width => {
    mount(<div data-testid="panel" style={{ width }}>
      <AddActionButton label="Add Sparkplug B group…" onClick={() => {}} data-testid="add" />
    </div>);
    await document.fonts.ready;
    const panel = screen.getByTestId('panel');
    const button = screen.getByTestId('add');
    const p = panel.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    expect(Math.abs((b.left + b.width / 2) - (p.left + p.width / 2))).toBeLessThanOrEqual(1);
    // One line: the button is no taller than its single-line height and the text does not wrap.
    expect(getComputedStyle(button).whiteSpace).toBe('nowrap');
    expect(b.height).toBeLessThan(40);
    expect(b.left).toBeGreaterThanOrEqual(p.left);
    expect(b.right).toBeLessThanOrEqual(p.right);
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    const style = getComputedStyle(button);
    expect(parseFloat(style.borderTopWidth)).toBeGreaterThan(0);
    expect(style.color).toBe(rgbOf(ACCENT));
  });

  it('keeps a LeftPanel footer visible while the list scrolls', async () => {
    const viewer = { leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined } as unknown as RVViewer;
    mount(<RVViewerProvider value={viewer}><LeftPanel title="List" onClose={() => {}} width={320}
      footer={<AddActionButton label="Add interface" onClick={() => {}} data-testid="footer-add" />}>
      <div data-testid="scroller" style={{ overflow: 'auto', flex: 1, minHeight: 0 }}>
        <div style={{ height: 4000 }}>long list</div>
      </div>
    </LeftPanel></RVViewerProvider>);
    const scroller = screen.getByTestId('scroller');
    const add = screen.getByTestId('footer-add');
    const before = add.getBoundingClientRect();
    scroller.scrollTop = 2000;
    await new Promise(resolve => requestAnimationFrame(resolve));
    const after = add.getBoundingClientRect();
    expect(after.top).toBe(before.top);
    expect(after.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(after.height).toBeGreaterThan(0);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.2b (R2-3) — the mobile floating band. On a phone the left panels
 * are full-screen at LEFT_PANEL_MOBILE_ZINDEX (10000); every floating window must
 * sit above them (10100-10499) and below the Projects dashboard (10500). A
 * viewport change between desktop and mobile moves all open windows into the
 * other band and keeps their order (replaces the old
 * `Math.max(zIndex, LEFT_PANEL_MOBILE_ZINDEX + 1)` in FloatingPanel).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { LeftPanel } from '../src/core/hmi/LeftPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack } from '../src/core/hmi/window-stack';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  FLOATING_BAND_DESKTOP, FLOATING_BAND_MOBILE, LEFT_PANEL_MOBILE_ZINDEX, PROJECTS_DASHBOARD_ZINDEX,
} from '../src/core/hmi/layout-constants';

const layout = vi.hoisted(() => ({ mobile: true }));
vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));

// LeftPanel reads the viewport insets (left-panel manager, editor state) through
// the viewer context — the minimal viewer the docked-panel tests use as well.
const viewer = {
  leftPanelManager: new LeftPanelManager(),
  getPlugin: () => undefined,
} as unknown as RVViewer;

function View({ tick = 0, onCloseA, onCloseB, onCloseSide }: {
  tick?: number; onCloseA: () => void; onCloseB: () => void; onCloseSide: () => void;
}) {
  return (
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <span data-testid="tick">{tick}</span>
        <LeftPanel title="Hierarchy" onClose={onCloseSide}><div>tree</div></LeftPanel>
        <FloatingPanel open title="A" panelId="band-a" role="dialog" aria-label="A" anchorToClick={false} persistGeometry={false} onClose={onCloseA}>
          <div>a body</div>
        </FloatingPanel>
        <FloatingPanel open title="B" panelId="band-b" role="dialog" aria-label="B" anchorToClick={false} persistGeometry={false} onClose={onCloseB}>
          <div>b body</div>
        </FloatingPanel>
      </RVViewerProvider>
    </ThemeProvider>
  );
}

const z = (name: string) => Number(getComputedStyle(screen.getByRole('dialog', { name })).zIndex);

beforeEach(() => { layout.mobile = true; _resetWindowStack(); localStorage.clear(); });
afterEach(() => { cleanup(); _resetWindowStack(); localStorage.clear(); });

describe('mobile floating band (plan-2578 R2-3)', () => {
  it('floating windows sit above the full-screen mobile side panel and below the dashboard', () => {
    const noop = () => {};
    render(<View onCloseA={noop} onCloseB={noop} onCloseSide={noop} />);
    for (const name of ['A', 'B']) {
      expect(z(name)).toBeGreaterThan(LEFT_PANEL_MOBILE_ZINDEX);
      expect(z(name)).toBeGreaterThanOrEqual(FLOATING_BAND_MOBILE.min);
      expect(z(name)).toBeLessThan(PROJECTS_DASHBOARD_ZINDEX);
    }
    expect(z('B')).toBeGreaterThan(z('A'));
  });

  it('Escape closes the topmost floating window first, never the docked side panel', () => {
    const a = vi.fn(); const b = vi.fn(); const side = vi.fn();
    render(<View onCloseA={a} onCloseB={b} onCloseSide={side} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(b).toHaveBeenCalledOnce();
    expect(a).not.toHaveBeenCalled();
    expect(side).not.toHaveBeenCalled();
  });

  it('a viewport change desktop <-> mobile moves both windows into the other band, order kept', () => {
    const noop = () => {};
    const { rerender } = render(<View onCloseA={noop} onCloseB={noop} onCloseSide={noop} />);
    // Bring A to the front on mobile.
    fireEvent.pointerDown(screen.getByText('a body'));
    expect(z('A')).toBeGreaterThan(z('B'));

    layout.mobile = false;
    act(() => { rerender(<View tick={1} onCloseA={noop} onCloseB={noop} onCloseSide={noop} />); });
    expect(z('B')).toBe(FLOATING_BAND_DESKTOP.min);
    expect(z('A')).toBe(FLOATING_BAND_DESKTOP.min + 1);

    layout.mobile = true;
    act(() => { rerender(<View tick={2} onCloseA={noop} onCloseB={noop} onCloseSide={noop} />); });
    expect(z('B')).toBe(FLOATING_BAND_MOBILE.min);
    expect(z('A')).toBe(FLOATING_BAND_MOBILE.min + 1);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Zoomable floating windows and the operator panel on top of them: the viewer
 * drags a corner or a side edge and the CONTENT scales with the window width
 * (aspect ratio kept, no wrapping, optional vertical scrolling), within a minimum and a cap;
 * a double-click on a handle resets to 1; the factor is a per-viewer
 * convenience in browser storage and never touches a document. Real browser,
 * real layout; no wall-clock assertions.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ConnectionModeController } from '../src/core/engine/rv-connection-mode';
import {
  OperatorPanel, OperatorPanelController, operatorPanelAnalogSignals, operatorPanelSignals,
  type OperatorPanelConfig,
} from '../src/core/hmi/operator-devices';
import { OPERATOR_ZOOM_MIN, OPERATOR_ZOOM_MAX } from '../src/core/hmi/operator-devices/OperatorPanel';
import { clampZoom } from '../src/core/hmi/panel-zoom';
import { effectiveZoom, zoomCap } from '../src/core/hmi/panel-zoom-body';

const layout = vi.hoisted(() => ({ mobile: false }));

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => layout.mobile,
}));

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const SPEC = { base: 200, min: 0.8, max: 1.2 };

function renderZoomable(panelId = 'zoom-a', props: Partial<React.ComponentProps<typeof FloatingPanel>> = {}) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <FloatingPanel
        open closable={false} autoHeight resizable={false} zoomable={SPEC} title="Zoom" panelId={panelId}
        defaultPosition={{ x: 100, y: 100 }} defaultWidth={200} {...props}
      >
        {props.children ?? <div data-testid="body" style={{ width: '100%', height: 100 }}>content</div>}
      </FloatingPanel>
    </ThemeProvider>,
  );
}

const panelEl = () => document.querySelector('[data-ui-panel]') as HTMLElement;
const width = () => parseFloat(getComputedStyle(panelEl()).width);
const left = () => parseFloat(getComputedStyle(panelEl()).left);
const zoomOf = () => Number((document.querySelector('[data-zoom-box]') as HTMLElement).dataset.zoom);
const handle = (dir: string) => document.querySelector(`[data-resize-dir="${dir}"]`) as HTMLElement | null;
const stored = (id: string) => localStorage.getItem(`rv-panel-zoom:${id}`);

function drag(dir: string, dx: number, dy: number, pointerId = 3) {
  const h = handle(dir);
  if (!h) throw new Error(`no ${dir} handle`);
  fireEvent.pointerDown(h, { pointerId, clientX: 300, clientY: 300 });
  fireEvent.pointerMove(window, { pointerId, clientX: 300 + dx, clientY: 300 + dy });
  fireEvent.pointerUp(window, { pointerId, clientX: 300 + dx, clientY: 300 + dy });
}

/** The lazy zoom body has arrived once the handles are there. */
const ready = () => vi.waitFor(() => expect(handle('se')).not.toBeNull(), { timeout: 15000 });

let capture: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  localStorage.clear();
  layout.mobile = false;
  capture = vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  capture.mockRestore();
  vi.restoreAllMocks();
});

describe('zoom maths (pure)', () => {
  it('clamps into the range and turns garbage into 1', async () => {
    expect(clampZoom(0.1, SPEC)).toBe(0.8);
    expect(clampZoom(9, SPEC)).toBe(1.2);
    expect(clampZoom(Number.NaN, SPEC)).toBe(1);
  });

  it('clamps to the operator panel range', () => {
    const spec = { base: 300, min: OPERATOR_ZOOM_MIN, max: OPERATOR_ZOOM_MAX };
    expect(clampZoom(0.1, spec)).toBe(0.6);
    expect(clampZoom(9, spec)).toBe(4);
  });

  it('ignores height in scroll mode while retaining width and maximum caps', () => {
    const spec = { ...SPEC, max: 5, heightCap: 'scroll' as const };
    const m = { naturalH: 100, chromeH: 40 };
    expect(zoomCap(spec, { w: 1000, h: 1000 }, 340, m)).toBe(4.92);
    expect(zoomCap({ ...spec, base: 100 }, { w: 1000, h: 1000 }, 340, m)).toBe(5);
    expect(zoomCap(spec, { w: 416, h: 1000 }, 340, m)).toBe(2);
    expect(zoomCap(spec, { w: 100, h: 100 }, 50, m)).toBe(1);
    expect(zoomCap({ ...SPEC, max: 5 }, { w: 1000, h: 1000 }, 340, m)).toBe(3);
  });

  it('reserves the desktop left inset when capping scroll-mode zoom', () => {
    const spec = { base: 440, min: 0.6, max: 4, heightCap: 'scroll' as const };
    const m = { naturalH: 100, chromeH: 40 };
    expect(zoomCap(spec, { w: 1600, h: 1000 }, 800, m, 72)).toBeCloseTo((1600 - 72 - 8) / 440, 5);
  });

  it('caps at the viewport but never forces a window below 1', async () => {
    const m = { naturalH: 100, chromeH: 40 };
    expect(zoomCap(SPEC, { w: 1000, h: 1000 }, 800, m)).toBe(1.2);
    expect(zoomCap({ ...SPEC, max: 5 }, { w: 416, h: 1000 }, 800, m)).toBeCloseTo(2, 5); // (416 - 16) / 200
    expect(zoomCap({ ...SPEC, max: 5 }, { w: 1000, h: 1000 }, 340, m)).toBeCloseTo(3, 5); // (340 - 40) / 100
    expect(zoomCap(SPEC, { w: 100, h: 100 }, 100, m)).toBe(1);
    expect(effectiveZoom(0.8, SPEC, 1)).toBe(0.8); // a choice at or below 1 is never changed by the viewport
    expect(effectiveZoom(1.2, SPEC, 1)).toBe(1);
  });
});

describe('a zoomable window', () => {
  it('starts at zoom 1 with the natural width and offers no top handles', async () => {
    renderZoomable();
    await ready();
    expect(width()).toBe(200);
    expect(zoomOf()).toBe(1);
    expect((document.querySelector('[data-zoom-box]') as HTMLElement).style.zoom).toBe('');
    for (const dir of ['e', 'w', 'sw', 'se']) expect(handle(dir), dir).not.toBeNull();
    for (const dir of ['n', 's', 'ne', 'nw']) expect(handle(dir), dir).toBeNull();
  });

  it('a corner drag zooms the window and its content proportionally (aspect kept)', async () => {
    renderZoomable();
    await ready();
    const body = screen.getByTestId('body');
    const h1 = body.getBoundingClientRect().height;
    drag('se', 20, 0);
    expect(width()).toBe(220);
    expect(zoomOf()).toBeCloseTo(1.1, 5);
    // The content is scaled as a whole: its box grows with the window, width and height alike.
    expect(body.getBoundingClientRect().width).toBeCloseTo(220, 0);
    expect(body.getBoundingClientRect().height / h1).toBeCloseTo(1.1, 2);
  });

  it('follows the vertical movement of a corner drag through the aspect ratio', async () => {
    renderZoomable();
    await ready();
    drag('se', 0, 20); // aspect 200 / 100: 20 px down is 40 px wider
    expect(width()).toBeGreaterThan(200);
    expect(zoomOf()).toBeGreaterThan(1);
  });

  it('clamps at the minimum and at the maximum without jumping', async () => {
    renderZoomable();
    await ready();
    drag('se', -500, 0);
    expect(width()).toBe(160);
    expect(zoomOf()).toBe(0.8);
    drag('se', 500, 0);
    expect(width()).toBe(240);
    expect(zoomOf()).toBe(1.2);
  });

  it('a side edge zooms too: the east edge keeps the left side, the west edge keeps the right side', async () => {
    renderZoomable();
    await ready();
    const x0 = left();
    drag('e', 20, 0);
    expect(zoomOf()).toBeCloseTo(1.1, 5);
    expect(left()).toBe(x0);
    cleanup();
    localStorage.clear();
    renderZoomable();
    await ready();
    const right0 = left() + width();
    drag('w', -20, 0);
    expect(zoomOf()).toBeCloseTo(1.1, 5);
    expect(left() + width()).toBeCloseTo(right0, 0);
  });

  it('a west drag stops at the custom left inset and keeps the right edge fixed', async () => {
    renderZoomable('zoom-inset', { edgeInsets: { left: 120 }, defaultPosition: { x: 140, y: 100 } });
    await ready();
    const right0 = left() + width();
    drag('w', -500, 0);
    expect(left()).toBeGreaterThanOrEqual(120);
    expect(left() + width()).toBeCloseTo(right0, 0);
  });

  it('a double-click on a handle resets to zoom 1 and forgets the stored factor', async () => {
    renderZoomable();
    await ready();
    drag('se', 20, 0);
    expect(stored('zoom-a')).toBe('1.1');
    fireEvent.doubleClick(handle('se')!);
    expect(width()).toBe(200);
    expect(zoomOf()).toBe(1);
    expect(stored('zoom-a')).toBeNull();
  });

  it('a double-tap with a finger resets too', async () => {
    renderZoomable();
    await ready();
    drag('se', 20, 0);
    const h = handle('se')!;
    for (const t of [10, 120]) {
      fireEvent.pointerDown(h, { pointerId: 7, pointerType: 'touch', clientX: 300, clientY: 300 });
      fireEvent.pointerUp(window, { pointerId: 7, pointerType: 'touch', clientX: 300, clientY: 300, timeStamp: t });
    }
    expect(zoomOf()).toBe(1);
  });

  it('remembers the factor per panel across a remount', async () => {
    const a = renderZoomable('zoom-a');
    await ready();
    drag('se', 20, 0);
    a.unmount();
    renderZoomable('zoom-b');
    await ready();
    expect(zoomOf()).toBe(1); // another panel: its own factor
    drag('se', -20, 0);
    cleanup();
    renderZoomable('zoom-a');
    await ready();
    expect(zoomOf()).toBeCloseTo(1.1, 5);
    expect(width()).toBe(220);
    cleanup();
    renderZoomable('zoom-b');
    await ready();
    expect(zoomOf()).toBeCloseTo(0.9, 5);
  });

  // Zoom 3 instead of 3.5: the harness viewport is about 414 px wide, so the width cap of base 100 is 3.34 now
  // (left inset reserved). 3 is a large factor above 1 and under that cap; the intent (a large zoom is stored,
  // restored and scrolls tall content) is unchanged, no assertion was loosened.
  it('round-trips zoom 3 and scrolls tall zoomed content with a fixed title bar', async () => {
    const props = {
      zoomable: { base: 100, min: 0.6, max: 4, heightCap: 'scroll' as const },
      children: <div style={{ height: 1000 }}>tall content</div>,
    };
    renderZoomable('zoom-large', props);
    await ready();
    drag('e', 200, 0);
    expect(zoomOf()).toBe(3);
    expect(stored('zoom-large')).toBe('3');
    cleanup();
    renderZoomable('zoom-large', props);
    await ready();
    expect(zoomOf()).toBe(3);
    const box = document.querySelector('[data-zoom-box]') as HTMLElement;
    const content = box.parentElement!;
    expect(getComputedStyle(content).overflowY).toBe('auto');
    expect(content.scrollHeight).toBeGreaterThan(content.clientHeight);
    const title = document.querySelector('[data-drag-handle]')!;
    expect(content.contains(title)).toBe(false);
    content.scrollTop = 200;
    expect(content.scrollTop).toBeGreaterThan(0);
    expect(panelEl().getBoundingClientRect().height).toBeLessThanOrEqual(window.innerHeight);
  });

  it('a collapsed zoomable window drags to the bottom edge and is lifted back on expand', async () => {
    // Orchestrator /fix 2026-11-28: the lift used the remembered content height
    // while only the title bar was showing, so a minimized operator panel stopped
    // far above the bottom edge.
    renderZoomable('zoom-collapse', { collapsible: true, children: <div style={{ height: 400 }}>tall</div> });
    await ready();
    fireEvent.click(screen.getByLabelText('Collapse panel'));
    const title = document.querySelector('[data-drag-handle]') as HTMLElement;
    const vh = window.innerHeight;
    fireEvent.pointerDown(title, { pointerId: 5, clientX: 150, clientY: 110 });
    fireEvent.pointerMove(window, { pointerId: 5, clientX: 150, clientY: vh + 500 });
    fireEvent.pointerUp(window, { pointerId: 5, clientX: 150, clientY: vh + 500 });
    const top = () => panelEl().getBoundingClientRect().top;
    // Title bar stays fully visible and grabbable (render clamp vh - 40).
    expect(top()).toBeGreaterThan(vh - 400);
    expect(top()).toBeLessThanOrEqual(vh - 40 + 1);
    fireEvent.click(screen.getByLabelText('Expand panel'));
    await vi.waitFor(() => expect(panelEl().getBoundingClientRect().bottom).toBeLessThanOrEqual(vh + 1));
  });

  it('renders and zooms when browser storage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    renderZoomable();
    await ready();
    expect(zoomOf()).toBe(1);
    drag('se', 20, 0);
    expect(zoomOf()).toBeCloseTo(1.1, 5);
  });

  it('ignores a corrupt stored factor and clamps an out-of-range one', async () => {
    localStorage.setItem('rv-panel-zoom:zoom-a', 'banana');
    renderZoomable('zoom-a');
    await ready();
    expect(zoomOf()).toBe(1);
    cleanup();
    localStorage.setItem('rv-panel-zoom:zoom-a', '40');
    renderZoomable('zoom-a');
    await ready();
    expect(zoomOf()).toBe(1.2);
  });

  it('is not offered in the mobile layout, and a plain FloatingPanel keeps its handles', async () => {
    layout.mobile = true;
    renderZoomable();
    expect(document.querySelector('[data-zoom-box]')).toBeNull();
    cleanup();
    layout.mobile = false;
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <FloatingPanel open closable={false} title="Plain" panelId="plain" defaultPosition={{ x: 100, y: 100 }}>
          <div>x</div>
        </FloatingPanel>
      </ThemeProvider>,
    );
    expect(document.querySelectorAll('[data-resize-dir]')).toHaveLength(8);
    expect(document.querySelector('[data-zoom-box]')).toBeNull();
  });
});

// ─── The operator panel ────────────────────────────────────────────────

const CONFIG: OperatorPanelConfig = {
  version: 1,
  id: 'zoom-op',
  title: 'Zoom panel',
  width: 290,
  columns: 3,
  buttons: [
    { label: 'Reset', signal: 'Reset', capColor: 'blue', row: 1, col: 1 },
    { label: 'Push', signal: 'Push', capColor: 'yellow', row: 2, col: 3 },
  ],
  selectors: [],
  estops: [],
  stackLight: [],
  status: [{ kind: 'idle', tone: 'neutral', text: 'READY' }],
};

function rig(config: OperatorPanelConfig) {
  const store = new SignalStore();
  for (const name of operatorPanelSignals(config)) store.register(name, `PLC/Z/${name}`, false);
  for (const name of operatorPanelAnalogSignals(config)) store.register(name, `PLC/Z/${name}`, 0, 'PLCInputFloat');
  let state: 'Connected' | 'Disconnected' = 'Disconnected';
  const mode = new ConnectionModeController({
    get connectionState() { return state; },
    setConnectionState: (s: 'Connected' | 'Disconnected') => { state = s; },
  });
  const panel = new OperatorPanelController(config);
  const viewer = { signalStore: store, connectionMode: mode, getPlugin: () => undefined };
  panel.start(viewer as never);
  render(
    <ThemeProvider theme={rvDarkTheme}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <OperatorPanel viewer={viewer as any} panelId={config.id} source={panel} title="Zoom panel" />
    </ThemeProvider>,
  );
  return { store };
}

describe('an operator panel window', () => {
  it('zooms with its window, remembers it and never touches the document', async () => {
    const before = JSON.stringify(CONFIG);
    rig(CONFIG);
    await ready();
    expect(width()).toBe(290);
    const w0 = (document.querySelector('[data-part="device-grid"]') as HTMLElement).getBoundingClientRect().width;
    drag('se', 29, 0);
    expect(zoomOf()).toBeCloseTo(1.1, 5);
    expect((document.querySelector('[data-part="device-grid"]') as HTMLElement).getBoundingClientRect().width / w0).toBeCloseTo(1.1, 2);
    expect(stored('zoom-op')).toBe('1.1');
    expect(JSON.stringify(CONFIG)).toBe(before);
    cleanup();
    rig(CONFIG);
    await ready();
    expect(zoomOf()).toBeCloseTo(1.1, 5);
  });

  // Zoom 1.1 instead of 1.2: with the left inset reserved the cap of this 290 px panel in the ~414 px harness viewport
  // is 1.15. The intent (a zoomed, scaled hit target still presses and releases) needs any factor above 1 under the cap.
  it('a momentary button still presses and releases at zoom 1.1, at its scaled position', async () => {
    localStorage.setItem('rv-panel-zoom:zoom-op', '1.1');
    const { store } = rig(CONFIG);
    expect(zoomOf()).toBeCloseTo(1.1, 5);
    const button = screen.getByRole('button', { name: /Reset/i });
    const r = button.getBoundingClientRect();
    // The scaled hit target is where it is drawn: a hit test at its centre finds the button.
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    expect(hit && (hit === button || button.contains(hit))).toBe(true);
    fireEvent.pointerDown(hit!, { pointerId: 1 });
    expect(store.getBool('Reset')).toBe(true);
    fireEvent.pointerUp(hit!, { pointerId: 1 });
    expect(store.getBool('Reset')).toBe(false);
    fireEvent.pointerDown(hit!, { pointerId: 2 });
    expect(store.getBool('Reset')).toBe(true);
    fireEvent.pointerLeave(hit!, { pointerId: 2 });
    expect(store.getBool('Reset')).toBe(false);
  });

  it('keeps the grip clear of the bottom-right control', async () => {
    rig(CONFIG);
    await ready();
    const grip = handle('se')!.getBoundingClientRect();
    const push = screen.getByRole('button', { name: /Push/i }).getBoundingClientRect();
    const overlaps = grip.left < push.right && grip.right > push.left && grip.top < push.bottom && grip.bottom > push.top;
    expect(overlaps).toBe(false);
  });

  it('a resizable panel keeps its own eight handles and is not zoomed', async () => {
    rig({ ...CONFIG, id: 'zoom-free', resizable: true, height: 300 });
    expect(document.querySelectorAll('[data-resize-dir]')).toHaveLength(8);
    expect(document.querySelector('[data-zoom-box]')).toBeNull();
  });
});

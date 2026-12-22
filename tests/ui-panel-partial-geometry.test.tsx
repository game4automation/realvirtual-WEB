// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { getPanelState } from '../src/core/hmi/floating-panel-store';
import type { RVViewer } from '../src/core/rv-viewer';

vi.mock('../src/hooks/use-mobile-layout', async original => ({ ...await original<typeof import('../src/hooks/use-mobile-layout')>(), useMobileLayout: () => false }));
vi.mock('../src/core/hmi/panel-anchor-store', async original => ({ ...await original<typeof import('../src/core/hmi/panel-anchor-store')>(), getRecentAnchorPoint: () => null, getCSSViewportSize: () => ({ w: 1600, h: 1200 }) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('position-only panel commands', () => {
  it.each([[150, 200], [0, 0]])('retains default size at %j before mount without storage', async (x, y) => {
    const id = `partial-${x}-${y}`;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    const ctx = { origin: 'ui' as const, viewer: {} as RVViewer };
    expect(await registry.execute('ui.panel', { panelId: id, pos: [x, y] }, ctx)).toMatchObject({ ok: true });
    render(<ThemeProvider theme={rvDarkTheme}><FloatingPanel panelId={id} title="Position test" open defaultWidth={420} defaultHeight={260} onClose={() => {}}>Content</FloatingPanel></ThemeProvider>);
    await waitFor(() => expect(getPanelState(id)).toMatchObject({ open: true, rect: { x, y, w: 420, h: 260 } }));
    await act(async () => {
      expect(await registry.execute('ui.panel', { panelId: id, rect: [300, 300, 500, 400], pos: [50, 50], collapsed: true }, ctx)).toMatchObject({ ok: false, reason: expect.stringContaining('mutually exclusive') });
    });
    expect(getPanelState(id)).toMatchObject({ collapsed: false, rect: { x, y, w: 420, h: 260 } });
    await act(async () => { expect(await registry.execute('ui.panel', { panelId: id, pos: [250, 350] }, ctx)).toMatchObject({ ok: true }); });
    await waitFor(() => expect(getPanelState(id).rect).toEqual({ x: 250, y: 350, w: 420, h: 260 }));
  });
});


it.each([1.25, 0.8])('round-trips logical panel coordinates at zoom %s and retains closed geometry', async zoom => {
  const { setUIZoom } = await import('../src/core/hmi/visual-settings-store');
  const { registerPanelOpener } = await import('../src/core/hmi/panel-registry');
  const { captureWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-capture');
  const id = `zoom-roundtrip-${zoom}`;
  setUIZoom(zoom);
  const off = registerPanelOpener(id, { title: 'Zoom test', setOpen() {} });
  const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
  const ctx = { origin: 'ui' as const, viewer: {} as RVViewer };
  const panel = (open: boolean) => <ThemeProvider theme={rvDarkTheme}><div style={{ zoom }}><FloatingPanel panelId={id} title="Zoom test" open={open} defaultWidth={420} defaultHeight={260} onClose={() => {}}>Content</FloatingPanel></div></ThemeProvider>;
  try {
    await registry.execute('ui.panel', { panelId: id, pos: [120, 160] }, ctx);
    const view = render(panel(true));
    await waitFor(() => expect(getPanelState(id).rect).toEqual({ x: 120, y: 160, w: 420, h: 260 }));
    const initial = getPanelState(id).rect!;
    for (const geometry of [{ pos: [initial.x, initial.y] }, { rect: [initial.x, initial.y, 500, 350] }]) {
      await act(async () => { await registry.execute('ui.panel', { panelId: id, ...geometry }, ctx); });
      await waitFor(() => expect(getPanelState(id).rect).toMatchObject({ x: 120, y: 160 }));
    }
    await waitFor(() => expect(getPanelState(id).rect?.w).toBe(500));
    view.rerender(panel(false));
    await waitFor(() => expect(getPanelState(id)).toMatchObject({ open: false, rect: { x: 120, y: 160, w: 500, h: 350 }, defaultSize: { w: 420, h: 260 } }));
    const captured = await captureWebStartLayout({ viewer: {} as RVViewer, context: ctx as never, parts: ['panels'] });
    expect(captured.Panels.find(p => p.Kind === id)).toMatchObject({ Open: false, X: 120, Y: 160, W: 500, H: 350 });
    view.unmount();
    render(panel(true));
    await waitFor(() => expect(getPanelState(id).rect).toEqual({ x: 120, y: 160, w: 500, h: 350 }));
  } finally { cleanup(); off(); setUIZoom(1); }
});

it('consumes pending position when a user saves resized geometry', async () => {
  const { setPanelPosition, savePanelGeometry, getPanelGeometryUpdate } = await import('../src/core/hmi/floating-panel-store');
  const id = 'pending-user-resize';
  setPanelPosition(id, [100, 120]);
  savePanelGeometry(id, { x: 110, y: 130, w: 580, h: 410 });
  expect(getPanelGeometryUpdate(id)).toMatchObject({ rect: [110, 130, 580, 410], pos: undefined });
  render(<ThemeProvider theme={rvDarkTheme}><FloatingPanel panelId={id} title="Resize test" open defaultWidth={420} defaultHeight={260} onClose={() => {}}>Content</FloatingPanel></ThemeProvider>);
  await waitFor(() => expect(getPanelState(id).rect).toEqual({ x: 110, y: 130, w: 580, h: 410 }));
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { getPanelState } from '../src/core/hmi/floating-panel-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { registerPanelOpener, panelOpeners } from '../src/core/hmi/panel-registry';
import { parseWebStartLayout } from '../src/core/engine/rv-web-start-layout';
import { startLayoutCandidates } from '../src/core/hmi/rv-struct-list-field-renderer';
import type { RVViewer } from '../src/core/rv-viewer';
import { startLayoutOperatorFixture } from './helpers/start-layout-operator-fixture';
import { WebOperatorPanelWindows } from '../src/core/hmi/operator-devices/WebOperatorPanelHost';

vi.mock('../src/hooks/use-mobile-layout', async original => ({ ...await original<typeof import('../src/hooks/use-mobile-layout')>(), useMobileLayout: () => false }));
vi.mock('../src/core/hmi/panel-anchor-store', async original => ({ ...await original<typeof import('../src/core/hmi/panel-anchor-store')>(), getRecentAnchorPoint: () => null, getCSSViewportSize: () => ({ w: 1600, h: 1200 }) }));
afterEach(cleanup);

describe('live panel state and opener discovery', () => {
  // plan-2578 P4 (changed on purpose, Thomas 2026-12-01): an operator ControlWindow never
  // closes — `ui.panel.close` is refused with the reason and closes nothing; its toggle
  // collapses and expands it; `ui.panel.open` still addresses the target.
  it('awaits operator host readiness, refuses to close the control window, toggles its collapse and reopens the addressed target', async () => {
    const { viewer, loaded, target, host, doc, component } = await startLayoutOperatorFixture();
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    const ctx = { viewer, origin: 'mcp' as const };
    const args = { panelId: 'operator-panel', target: loaded.registry.getAddressForNode(target)! };
    try {
      render(<ThemeProvider theme={rvDarkTheme}><WebOperatorPanelWindows viewer={viewer} /></ThemeProvider>);
      await waitFor(() => expect(document.querySelector('[data-ui-panel]')).not.toBeNull());
      await act(async () => {
        expect(await registry.execute('ui.panel.close', args, ctx))
          .toMatchObject({ ok: false, reason: 'Operator panels collapse instead of closing' });
      });
      expect(document.querySelector('[data-ui-panel]')).not.toBeNull();
      expect(host.entries[0].open).toBe(true);
      const panelId = host.entries[0].panelId;
      const collapsedBefore = getPanelState(panelId).collapsed;
      await act(async () => { expect(await registry.execute('ui.panel.toggle', args, ctx)).toMatchObject({ ok: true }); });
      await waitFor(() => expect(getPanelState(panelId).collapsed).toBe(!collapsedBefore));
      expect(host.entries[0].open).toBe(true);
      expect(panelOpeners.get('operator-panel')?.currentTarget?.()).toBe(args.target);
      await act(async () => { expect(await registry.execute('ui.panel.open', args, ctx)).toMatchObject({ ok: true }); });
      expect(document.querySelector('[data-ui-panel]')).not.toBeNull();
      expect(host.entries[0].open).toBe(true);
    } finally { cleanup(); host.dispose(); component.dispose(); doc.dispose(); }
  });
  it('reports a moved rectangle while the panel is still open', async () => {
    const id = 'live-state-test';
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    render(<ThemeProvider theme={rvDarkTheme}><FloatingPanel panelId={id} title="Live state" open onClose={() => {}}>Content</FloatingPanel></ThemeProvider>);
    await act(async () => { expect(await registry.execute('ui.panel', { panelId: id, rect: [180, 220, 420, 300] }, { origin: 'ui', viewer: {} as RVViewer })).toMatchObject({ ok: true }); });
    await waitFor(() => expect(getPanelState(id)).toMatchObject({ open: true, rect: { x: 180, y: 220, w: 420, h: 300 } }));
    expect(document.querySelector('[data-ui-panel]')).not.toBeNull();
    const capture = vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
    try {
      const handle = document.querySelector('[data-drag-handle]')!;
      fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 200, clientY: 230 });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 240, clientY: 280 });
      await waitFor(() => expect(getPanelState(id)).toMatchObject({ open: true, rect: { x: 220, y: 270, w: 420, h: 300 } }));
      fireEvent.pointerUp(window, { pointerId: 1 });
    } finally { capture.mockRestore(); }
  });

  it('discovers newly registered kinds and removes their unknown-kind warning', () => {
    const kind = 'extension-panel-test';
    const raw = { Panels: [{ Kind: kind }] };
    expect(parseWebStartLayout(raw).issues.some(i => i.message.includes('Unknown panel kind'))).toBe(true);
    const off = registerPanelOpener(kind, { title: 'Extension', currentTarget: () => '#target', setOpen() {} });
    try {
      expect(panelOpeners.get(kind)?.currentTarget?.()).toBe('#target');
      expect(startLayoutCandidates('Kind', { componentType: 'WebStartLayout', fieldName: 'Panels', viewer: {} as RVViewer })).toContain(kind);
      expect(parseWebStartLayout(raw).issues).toEqual([]);
    } finally { off(); }
    expect(parseWebStartLayout(raw).issues.some(i => i.message.includes('Unknown panel kind'))).toBe(true);
  });

  it('returns a reason for a missing opener through the registry without throwing', async () => {
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    await expect(registry.execute('ui.panel.open', { panelId: 'missing-extension-test' }, { origin: 'mcp', viewer: {} as RVViewer })).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("Unknown panel 'missing-extension-test'") });
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 §9 (R-ADD (b), SOL 3) — "Add interface" in the CONNECT panel footer, real Chromium:
 *
 *  - at 280 and 360 px the add sits centred in its own row ABOVE "Log", both visible,
 *    nothing overflows the panel;
 *  - the add row costs at most one signal-row height of list space at the desktop
 *    (24 px button + row padding; it replaces the header button);
 *  - on a coarse pointer the theme's 44 px minimum applies to it (the matching
 *    `@media (pointer: coarse)` rule is in effect for this button);
 *  - the header of the interface list no longer carries an add.
 */

import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ hookTimeout: 60_000, testTimeout: 30_000 });
import { act, cleanup, render, screen } from '@testing-library/react';
import { CssBaseline } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { ConnectPanel } from '../../src/core/hmi/ConnectPanel';
import { LeftPanelManager } from '../../src/core/hmi/left-panel-manager';
import { _resetConnectStore, connectToServer, getConnectSnapshot } from '../../src/core/hmi/connect-store';
import { clearLicenseStatus, fetchLicenseStatus } from '../../src/core/hmi/license-store';
import { LS_KEY_CONNECT_PANEL_WIDTH } from '../../src/core/hmi/layout-constants';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { ConnectInterface } from '../../src/core/hmi/connect-types';

const iface: ConnectInterface = { id: 's7-1', type: 'S7', enabled: false, signals: [] };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(async () => {
  _resetConnectStore();
  clearLicenseStatus();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/interface-types')) return json({ types: [] });
    if (url.endsWith('/config/interfaces')) return json([iface]);
    if (url.endsWith('/health')) return json({ status: 'ok' });
    if (url.endsWith('/license/status')) return json({
      state: 'LicensedCommunity', gatewayAllowed: true, maxSignals: 20, admittedSignals: 0,
      effectiveNow: '2026-12-08T12:00:00Z', overLimitSignals: [],
    });
    if (url.endsWith('/config/mirrors') || url.endsWith('/config/mappings')) return json([]);
    return json({}, 404);
  }));
  await act(async () => {
    await connectToServer();
    await fetchLicenseStatus(getConnectSnapshot().serverUrl);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  _resetConnectStore();
  clearLicenseStatus();
  localStorage.clear();
});

async function mountPanel(width: number) {
  localStorage.setItem(LS_KEY_CONNECT_PANEL_WIDTH, String(width));
  const lpm = new LeftPanelManager();
  lpm.open('connect', width);
  const viewer = {
    signalStore: null, registry: null, signalBindingManager: undefined, leftPanelManager: lpm,
    loadTrust: { trusted: true }, lastLoadResult: null, getPlugin: () => undefined,
  } as unknown as RVViewer;
  render(<ThemeProvider theme={rvDarkTheme}><CssBaseline />
    <RVViewerProvider value={viewer}><ConnectPanel /></RVViewerProvider>
  </ThemeProvider>);
  await document.fonts.ready;
}

/** True when a `@media (pointer: coarse)` rule with min-height 44px targets `el`. */
function coarseMinHeightRuleApplies(el: Element): boolean {
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSMediaRule) || !rule.conditionText.includes('pointer: coarse')) continue;
      for (const inner of Array.from(rule.cssRules)) {
        if (inner instanceof CSSStyleRule && inner.style.minHeight === '44px' && el.matches(inner.selectorText)) return true;
      }
    }
  }
  return false;
}

describe('CONNECT footer add (plan-2701)', () => {
  it.each([280, 360])('puts Add interface centred in its own row above Log at %i px', async width => {
    await mountPanel(width);
    const add = screen.getByTestId('connect-add-interface');
    const log = screen.getByRole('button', { name: 'Log' });
    const panel = add.closest('[data-left-panel]') as HTMLElement;
    const p = panel.getBoundingClientRect();
    const a = add.getBoundingClientRect();
    const l = log.getBoundingClientRect();
    // Own row above Log.
    expect(a.bottom).toBeLessThanOrEqual(l.top + 0.5);
    // Centred over the full panel width (the footer spans it).
    expect(Math.abs((a.left + a.width / 2) - (p.left + p.width / 2))).toBeLessThanOrEqual(1);
    // Both visible inside the panel, nothing overflows.
    expect(a.height).toBeGreaterThan(0);
    expect(l.height).toBeGreaterThan(0);
    expect(a.right).toBeLessThanOrEqual(p.right);
    expect(l.bottom).toBeLessThanOrEqual(p.bottom + 0.5);
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    // The interface list header carries no add any more.
    expect(screen.getAllByRole('button', { name: 'Add interface' })).toHaveLength(1);
  });

  it('costs at most one row at the desktop and grows to 44 px on a coarse pointer', async () => {
    await mountPanel(360);
    const add = screen.getByTestId('connect-add-interface');
    // The button sits in its tooltip wrapper inside the row (plan-2701 P2 review fix 3).
    const row = add.closest('.rv-add-action-row') as HTMLElement;
    expect(row.classList.contains('rv-add-action-row')).toBe(true);
    expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(36);
    expect(coarseMinHeightRuleApplies(add)).toBe(true);
  });
});

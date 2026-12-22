// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { LeftPanel } from '../src/core/hmi/LeftPanel';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { ConnectPanel } from '../src/core/hmi/ConnectPanel';
import { ConnectOptionsWindow } from '../src/core/hmi/ConnectOptionsWindow';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { LS_KEY_CONNECT_PANEL_WIDTH } from '../src/core/hmi/layout-constants';
import { _resetConnectStore, connectToServer, setServerUrl } from '../src/core/hmi/connect-store';
import { applyConnectPerformanceFromHealth } from '../src/core/hmi/connect-performance';
import { getLoopProbeSnapshot, type LoopProbeStatus } from '../src/core/hmi/connect-loop-probe';
import { formatDecimal } from '../src/core/hmi/rv-number-format';
import { clearLicenseStatus } from '../src/core/hmi/license-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { registerConnectSubWindows } from '../src/core/hmi/connect-window-openers';
import { resetConnectOptionsWindowForTests } from '../src/core/hmi/connect-options-window-store';

const idle: LoopProbeStatus = { state: 'idle', reason: null, outSignal: 'Probe_Out', inSignal: 'Probe_In',
  requested: 200, completed: 0, samples: 0, timeouts: 0, meanMs: null, minMs: null, maxMs: null, p95Ms: null };
let status: LoopProbeStatus;
let postArgs: unknown[];
let heldStatus: Promise<Response> | null;
let performance: string | undefined;
let counter = 0;

beforeEach(async () => {
  localStorage.clear(); sessionStorage.clear(); clearLicenseStatus();
  _resetConnectStore(); setServerUrl(`http://settings-${++counter}.test:5100`);
  status = { ...idle }; postArgs = []; heldStatus = null; performance = 'High';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/diagnose/loop-probe')) {
      if (init?.method === 'POST') {
        const args = JSON.parse(String(init.body)); postArgs.push(args);
        status = { ...idle, state: 'running', requested: args.samples, completed: 120, samples: 120 };
        return Response.json(status, { status: 202 });
      }
      return heldStatus ?? Response.json(status);
    }
    return Response.json(url.endsWith('/health') ? { status: 'ok', version: '6.7.7', performance }
      : url.endsWith('/signals') ? { types: { Probe_Out: 'PLCOutputBool', Probe_In: 'PLCInputBool' } }
      : url.endsWith('/interface-types') ? { types: [] }
      : url.endsWith('/config/profiles') ? { profiles: [], active: null }
      : url.endsWith('/config') ? {} : []);
  }));
  await connectToServer();
});
const windowReleases: (() => void)[] = [];
afterEach(() => {
  cleanup(); _resetConnectStore(); clearLicenseStatus(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  for (const release of windowReleases.splice(0)) release();
  resetConnectOptionsWindowForTests();
});

function createViewer() {
  const leftPanelManager = new LeftPanelManager(); leftPanelManager.open('connect', 390);
  // The Settings window's triggers are `ui.panel.open/toggle` (plan-2578 P4); its opener
  // comes with the connect plugin, registered here the way the plugin does it.
  windowReleases.push(registerConnectSubWindows(leftPanelManager, { preloadHost: async () => {} }));
  return {
    modes: { activeMode: 'hmi' }, leftPanelManager, signalStore: null, registry: null,
    signalBindingManager: undefined, loadTrust: { trusted: true }, lastLoadResult: null, getPlugin: () => undefined,
  } as unknown as RVViewer;
}

function mountFloatingPanelRoot() {
  // Mount before the consumer renders, just as HMIShell does for its panels.
  // Otherwise the sidebar Paper becomes the fixed panel's containing block.
  render(<div id="rv-floating-panel-root" style={{ pointerEvents: 'none' }} />);
}

function mountPanel() {
  localStorage.setItem(LS_KEY_CONNECT_PANEL_WIDTH, '390');
  mountFloatingPanelRoot();
  return render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={createViewer()}><ConnectPanel /></RVViewerProvider></ThemeProvider>);
}
const performanceButton = () => screen.findByRole('button', { name: 'Performance: High' });
const responseToggle = () => screen.findByRole('button', { name: /[▾▸] Response time/ });
const measureButton = () => screen.getByRole('button', { name: 'Measure' }) as HTMLButtonElement;
// plan-2578 W12: every window X is "Close" - the floating window's, not the docked sidebar's (data-left-panel).
const windowClose = () => screen.getAllByRole('button', { name: 'Close' }).find(b => !b.closest('[data-left-panel]'))!;
async function expectPerformanceFocus() {
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Performance level' })));
}

describe('CONNECT Settings diagnostics navigation', () => {
  it('opens Performance level from the summary and lazy-mounts the form only on expansion', async () => {
    mountPanel();
    expect(screen.queryByLabelText('Output signal')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Low' })).toBeNull();
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
    const trigger = await performanceButton();
    const signalCallsBefore = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/signals')).length;
    fireEvent.click(trigger); await expectPerformanceFocus();
    expect(scroll).toHaveBeenCalled();
    const toggle = await responseToggle();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('Output signal')).toBeNull();
    const gatewayCalls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(gatewayCalls.filter(url => url.endsWith('/signals'))).toHaveLength(signalCallsBefore);
    fireEvent.click(toggle);
    expect(await screen.findByLabelText('Output signal')).toBeTruthy();
    expect(screen.queryByText('Response time', { exact: true })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByLabelText('Output signal')).toBeNull();
  });

  it('opens the measurement part at the expanded Response time entry', async () => {
    status = { ...idle, state: 'done', completed: 200, samples: 200, meanMs: 4.2 };
    mountPanel();
    const result = await screen.findByRole('button', { name: `· Response time ${formatDecimal(4.2, 1)} ms` });
    fireEvent.click(result);
    const toggle = await responseToggle();
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    await screen.findByLabelText('Output signal');
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(windowClose());
    await waitFor(() => expect(document.activeElement).toBe(result));
  });

  it('shows unavailable for an older gateway and disables the selection with its reason', async () => {
    performance = undefined;
    applyConnectPerformanceFromHealth(undefined); mountPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Performance: unavailable' }));
    await expectPerformanceFocus();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Low' }) as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByRole('button', { name: 'High' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('This CONNECT gateway does not support performance levels. Update CONNECT to use this setting.')).toBeTruthy();
  });

  it('shows Realtime as the selected level and does not select High for it (plan-2360: Realtime is selectable)', async () => {
    performance = 'Realtime';
    applyConnectPerformanceFromHealth('Realtime'); mountPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Performance: Realtime' }));
    await expectPerformanceFocus();
    expect(screen.getByRole('button', { name: 'High' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Realtime' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/Simulation runs at 250 Hz/)).toBeTruthy();
  });

  it('preserves all inputs and the running measurement across collapse, close and reopen, blocking start during refresh', async () => {
    mountPanel(); fireEvent.click(await performanceButton()); fireEvent.click(await responseToggle());
    await screen.findByRole('option', { name: 'Probe_Out' });
    fireEvent.change(screen.getByLabelText('Output signal'), { target: { value: 'Probe_Out' } });
    fireEvent.change(screen.getByLabelText('Input signal'), { target: { value: 'Probe_In' } });
    for (const [label, value] of [['Samples', '240'], ['Pause', '25'], ['Timeout', '3000']]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    await waitFor(() => expect(measureButton().disabled).toBe(false)); fireEvent.click(measureButton());
    await waitFor(() => expect(postArgs).toEqual([{ outSignal: 'Probe_Out', inSignal: 'Probe_In', samples: 240, pauseMs: 25, timeoutMs: 3000 }]));
    await screen.findByRole('button', { name: '· Measuring 120 / 240' });
    fireEvent.click(await responseToggle());
    expect(screen.queryByLabelText('Output signal')).toBeNull();
    fireEvent.click(windowClose());
    let finish!: (response: Response) => void;
    heldStatus = new Promise(resolve => { finish = resolve; });
    fireEvent.click(screen.getByRole('button', { name: '· Measuring 120 / 240' }));
    await screen.findByLabelText('Output signal');
    await waitFor(() => expect(getLoopProbeSnapshot().checking).toBe(true));
    expect(measureButton().disabled).toBe(true);
    for (const [label, value] of [['Output signal', 'Probe_Out'], ['Input signal', 'Probe_In'], ['Samples', '240'], ['Pause', '25'], ['Timeout', '3000']]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(value);
    }
    status = { ...status, state: 'done', meanMs: 4.2 };
    await act(async () => { heldStatus = null; finish(Response.json(status)); });
    await waitFor(() => expect(measureButton().disabled).toBe(false));
    expect(postArgs).toHaveLength(1);
    expect(await screen.findByRole('button', { name: `· Response time ${formatDecimal(4.2, 1)} ms` })).toBeTruthy();
  });

  it.each(['{Enter}', ' '])('opens from the keyboard with %s and restores focus on Escape', async key => {
    mountPanel(); const trigger = await performanceButton(); trigger.focus();
    await userEvent.keyboard(key); await expectPerformanceFocus();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('CONNECT Settings')).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it.each(['{Enter}', ' '])('opens the measurement part from the keyboard with %s', async key => {
    status = { ...idle, state: 'running', completed: 120 };
    mountPanel();
    const trigger = await screen.findByRole('button', { name: '· Measuring 120 / 200' });
    trigger.focus(); await userEvent.keyboard(key);
    const toggle = await responseToggle();
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    await screen.findByLabelText('Output signal');
    expect(document.activeElement).toBe(toggle);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('revisits the same target in an open window and restores focus to the latest trigger', async () => {
    mountPanel(); const trigger = await performanceButton(); fireEvent.click(trigger); await expectPerformanceFocus();
    const toggle = await responseToggle(); toggle.focus();
    fireEvent.click(trigger); await expectPerformanceFocus();
    fireEvent.click(windowClose());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('keeps the summary inside a narrow panel and wraps a long diagnostic value with ellipsis', async () => {
    status = { ...idle, state: 'running', completed: Number.MAX_VALUE, requested: Number.MAX_VALUE };
    mountPanel(); await screen.findByRole('button', { name: /Measuring/ });
    const summary = screen.getByTestId('connect-performance-summary');
    expect(getComputedStyle(summary).flexWrap).toBe('wrap');
    // The test page is narrower than a desktop window, so the side panel spans it (414 px here)
    // instead of its stored 390 px. What must hold at any narrow width: the line never exceeds
    // the box it sits in, and nothing scrolls sideways.
    expect(summary.getBoundingClientRect().width).toBeLessThanOrEqual(summary.parentElement!.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    expect(summary.scrollWidth).toBeLessThanOrEqual(summary.clientWidth);
    const buttons = within(summary).getAllByRole('button');
    expect(buttons[1].getBoundingClientRect().top).toBeGreaterThan(buttons[0].getBoundingClientRect().top);
    expect(getComputedStyle(buttons[1].querySelector('span')!).textOverflow).toBe('ellipsis');
  });

  it('supports the project caller profile target and repeated opening requests', async () => {
    const props = { open: true, section: 'profile' as const, onClose: () => {}, onProfileSwitched: () => {} };
    const view = render(<ThemeProvider theme={rvDarkTheme}><ConnectOptionsWindow {...props} openRequest={1} /></ThemeProvider>);
    const region = screen.getByRole('region', { name: 'Configuration profile' });
    await waitFor(() => expect(document.activeElement).toBe(region));
    screen.getByRole('region', { name: 'Connection' }).focus();
    view.rerender(<ThemeProvider theme={rvDarkTheme}><ConnectOptionsWindow {...props} openRequest={2} /></ThemeProvider>);
    expect(document.activeElement).toBe(region);
  });
});


describe('sidebar floating windows', () => {
  it.each(['CONNECT Settings', 'Log', 'Browse'])('keeps %s above the sidebar and inside a 390 px viewport', async title => {
    const original = { w: window.innerWidth, h: window.innerHeight };
    await page.viewport(390, 844);
    try {
      const onClose = vi.fn();
      // The shell portal bypasses the sidebar Paper's backdrop-filter stacking context.
      mountFloatingPanelRoot();
      render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={createViewer()}>
        <LeftPanel title="Sidebar" onClose={() => {}}>
          <FloatingPanel open title={title} onClose={onClose} persistGeometry={false}>
            <span>Window content</span>
          </FloatingPanel>
        </LeftPanel>
      </RVViewerProvider></ThemeProvider>);
      const panel = screen.getByText(title).closest('[data-ui-panel]') as HTMLElement;
      await waitFor(() => {
        const rect = panel.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
        expect(panel.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))).toBe(true);
      });
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
      await userEvent.click(windowClose());
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      cleanup();
      await page.viewport(original.w, original.h);
    }
  });

  it.each([false, true])('places Settings beside the sidebar unless geometry is saved (saved: %s)', async saved => {
    const original = { w: window.innerWidth, h: window.innerHeight };
    await page.viewport(1600, 900);
    try {
      // This rectangle fits the viewport, so restoration must keep it exactly,
      // even though the fresh-placement preference would put it beside the sidebar.
      if (saved) localStorage.setItem('rv-panel-geo:connect-options', JSON.stringify({ x: 120, y: 100, w: 420, h: 500 }));
      mountPanel();
      fireEvent.click(await performanceButton());
      await expectPerformanceFocus();
      const panel = screen.getByText('CONNECT Settings').closest('[data-ui-panel]') as HTMLElement;
      await waitFor(() => {
        const rect = panel.getBoundingClientRect();
        if (saved) {
          expect(rect.left).toBe(120);
          expect(rect.top).toBe(100);
          // The stored size is the panel's content box; its 1 px border adds 2 px to the outer rectangle.
          expect(Math.abs(rect.width - 420)).toBeLessThanOrEqual(2);
          expect(Math.abs(rect.height - 500)).toBeLessThanOrEqual(2);
        } else {
          const sidebar = document.querySelector('[data-left-panel="left"]')!;
          expect(rect.left).toBeGreaterThan(sidebar.getBoundingClientRect().right);
          expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
        }
      });
    } finally {
      cleanup();
      await page.viewport(original.w, original.h);
    }
  });
});

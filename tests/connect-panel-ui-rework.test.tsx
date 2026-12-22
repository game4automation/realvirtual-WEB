// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { ThemeProvider } from '@mui/material/styles';
import { ConnectPanel, InterfaceCard, SignalListView, interfaceStatusColor, interfacePowerColor } from '../src/core/hmi/ConnectPanel';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { ISA_GREEN, ISA_RED, ISA_AMBER } from '../src/core/hmi/isa-colors';
import { collectWriteGateCandidates } from '../src/core/hmi/ConnectWriteGateNotice';
import { interfaceTypeLabel } from '../src/core/hmi/connect-panel-shared';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { ConnectAutoMapSection } from '../src/core/hmi/ConnectAutoMapSection';
import { MappedBadge } from '../src/core/hmi/MappedBadge';
import {
  _resetConnectStore, connectToServer, fetchInterfaces, fetchInterfaceTypes, getConnectSnapshot, reconcileInterfaces, updateInterface,
  type ConnectInterface,
} from '../src/core/hmi/connect-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { clearLicenseStatus, fetchLicenseStatus, type LicenseStatus } from '../src/core/hmi/license-store';
import { ICON_SIZE, INK_LOW, INK_MID, ON_ACCENT } from '../src/core/hmi/shared-sx';
import { _store } from '../src/core/hmi/connect-state';
import { _friendlyError } from '../src/core/hmi/connect-config-ops';
import type { GatewayErrorKind } from '../src/core/hmi/connect-types';

vi.mock('../src/core/hmi/connect-config-ops', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-config-ops')>();
  return { ...actual, updateInterface: vi.fn(actual.updateInterface) };
});

// Warm the chunk outside the per-test limit; each first lazy mount still needs its import awaited.
await import('../src/core/hmi/SignalEditDialog');

async function finishPowerColor(button: HTMLElement) {
  // A style read creates pending CSS transitions before capturing their completion promises.
  void getComputedStyle(button).backgroundColor;
  const animations = button.getAnimations();
  const finished = animations.map(animation => animation.finished);
  animations.forEach(animation => animation.finish());
  await Promise.all(finished);
}

function cssColor(value: string) {
  const probe = document.createElement('span');
  probe.style.color = value;
  return probe.style.color;
}

const viewer = { signalStore: null, registry: null, signalBindingManager: undefined } as unknown as RVViewer;
const empty: ConnectInterface = { id: 's7-1', type: 'S7', enabled: false, signals: [] };
const schema = {
  supportsDiscovery: false, supportsManualAdd: true, addressValidatable: false,
  directionFromAddress: false, addressLabel: 'Address', addressHint: '',
  addressExamples: ['%I0.0'], dataTypes: ['Bool'],
};

function wrap(children: ReactNode) {
  return <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>{children}</RVViewerProvider></ThemeProvider>;
}

function list(iface = empty, loading = false, onBrowse?: () => void, onImport?: () => void) {
  return wrap(<div style={{ height: 400, display: 'flex', flexDirection: 'column' }}>
    <SignalListView iface={iface} overLimitSignals={[]} loading={loading} onBrowse={onBrowse} onImport={onImport} />
  </div>);
}

beforeEach(async () => {
  _resetConnectStore();
  clearLicenseStatus();
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.endsWith('/interface-types') ? { types: [
      { type: 'S7', label: 'S7', defaults: {}, signals: schema },
      { type: 'CtrlX', label: 'CtrlX', defaults: {}, signals: { ...schema, supportsDiscovery: true } },
      { type: 'Udp', label: 'UDP (binary telegram)', defaults: {}, signals: schema },
      { type: 'Udp', preset: 'SEW-UDP', label: 'SEW MOVI-C (UDP)', defaults: {}, signals: schema },
    ] } : url.endsWith('/config/interfaces') ? [empty] : {};
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  }));
  await fetchInterfaceTypes();
  await fetchInterfaces();
});

afterEach(() => {
  cleanup();
  setViewLockPolicy({})();
  vi.unstubAllGlobals();
  _resetConnectStore();
  clearLicenseStatus();
  localStorage.clear();
});

describe('CONNECT panel presentation', () => {
  it.each(['unreachable', 'timeout', 'refused-origin', 'lna-blocked', 'lna-undecided', undefined] as const)(
    'uses the diagnosis for the opener and error actions: %s', async (errorKind: GatewayErrorKind | undefined) => {
      const lpm = new LeftPanelManager(); lpm.open('connect', 360);
      const panelViewer = {
        ...viewer, leftPanelManager: lpm, loadTrust: { trusted: true }, lastLoadResult: null,
        getPlugin: () => undefined,
      } as unknown as RVViewer;
      // The deliberately misleading prefix with no kind proves that presentation never parses text.
      const errorMessage = errorKind ? _friendlyError(new TypeError('Failed to fetch'), 'http://localhost:5100', errorKind)
        : 'No gateway answered at an ordinary application error';
      _store.set({ state: 'error', errorMessage, errorKind, interfaces: [] });
      render(wrap(<RVViewerProvider value={panelViewer}><ConnectPanel /></RVViewerProvider>));
      const setup = errorKind === 'unreachable' || errorKind === 'timeout';
      expect(!!screen.queryByText('Connect this viewer to real automation')).toBe(setup || errorKind === 'lna-undecided');
      expect(!!screen.queryByText(errorMessage)).toBe(!setup);
      expect(!!screen.queryByRole('button', { name: 'Copy origin' })).toBe(errorKind === 'refused-origin');
      if (errorKind === 'refused-origin' || errorKind === 'lna-blocked' || errorKind === 'lna-undecided') {
        const sets = errorKind === 'lna-undecided' ? 1 : 0;
        expect(screen.queryAllByRole('link', { name: /^Download realvirtual CONNECT/ })).toHaveLength(sets);
        expect(screen.queryAllByTestId('connect-capabilities')).toHaveLength(sets);
        expect(screen.queryByText('What realvirtual CONNECT adds')).toBeNull();
      }
      if (errorKind === 'refused-origin') {
        const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
        try {
          fireEvent.click(screen.getByRole('button', { name: 'Copy origin' }));
          await waitFor(() => expect(copy).toHaveBeenCalledWith(location.origin));
          await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy());
        } finally { copy.mockRestore(); }
      }
    },
  );

  it.each(['missing', 'rejected'] as const)('shows selectable origin and Copy failed when clipboard is %s', async failure => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: failure === 'missing' ? undefined
      : { writeText: vi.fn().mockRejectedValue(new Error('Clipboard denied')) } });
    try {
      const lpm = new LeftPanelManager(); lpm.open('connect', 360);
      const panelViewer = { ...viewer, leftPanelManager: lpm, loadTrust: { trusted: true }, lastLoadResult: null,
        getPlugin: () => undefined } as unknown as RVViewer;
      _store.set({ state: 'error', errorKind: 'refused-origin', interfaces: [],
        errorMessage: _friendlyError(new TypeError('Failed to fetch'), 'http://localhost:5100', 'refused-origin') });
      render(wrap(<RVViewerProvider value={panelViewer}><ConnectPanel /></RVViewerProvider>));
      fireEvent.click(screen.getByRole('button', { name: 'Copy origin' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Copy failed' })).toBeTruthy());
      const origin = screen.getByText(location.origin, { selector: 'span[role="status"]' });
      expect(origin.textContent).toBe(location.origin);
      expect(getComputedStyle(origin).userSelect).toBe('text');
    } finally {
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('labels mapping counts explicitly while preserving the default badge', () => {
    const view = render(wrap(<MappedBadge mapped={0} total={0} problems={0} hasReport={false} presentation="panel" />));
    expect(screen.getByTestId('mapped-badge').textContent).toBe('Not checked');
    expect(screen.getByTestId('mapped-badge').classList.contains('MuiTypography-root')).toBe(true);
    expect(screen.getByTestId('mapped-badge').classList.contains('MuiChip-root')).toBe(false);
    view.rerender(wrap(<MappedBadge mapped={0} total={23} problems={23} presentation="panel" />));
    expect(screen.getByTestId('mapped-badge').textContent).toBe('0 of 23 mapped');
    expect(screen.getByTestId('mapped-badge').classList.contains('MuiChip-root')).toBe(false);
    view.rerender(wrap(<MappedBadge mapped={0} total={23} problems={23} />));
    expect(screen.getByTestId('mapped-badge').textContent).toBe('0 / 23');
    expect(screen.getByTestId('mapped-badge').classList.contains('MuiChip-root')).toBe(true);
  });

  it('shows enablement and connection status, and toggles the interface with Enter and Space', async () => {
    // Native input: real timers, polling accepted (LOP #365).
    vi.useRealTimers();
    const onToggle = vi.fn();
    const onSetEnabled = vi.fn();
    function Card({ enabled = false, status = 'Stopped' }) {
      const [expanded, setExpanded] = useState(false);
      return <InterfaceCard iface={{ ...empty, enabled }} status={status} expanded={expanded} overLimitSignals={[]}
        onToggle={() => { onToggle(); setExpanded(v => !v); }} onSetEnabled={onSetEnabled}
        onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />;
    }
    const view = render(wrap(<Card />));
    expect(screen.queryByText('Not enabled')).toBeNull();
    expect(screen.queryByText('Stopped')).toBeNull();
    const enable = screen.getByRole('button', { name: /^Enable .*s7-1$/, pressed: false });
    expect(enable.querySelector('[data-testid="PowerSettingsNewIcon"]')).toBeTruthy();
    const row = screen.getByRole('button', { name: "Interface 's7-1'" });
    await userEvent.keyboard('{Tab}');
    await waitFor(() => expect(document.activeElement).toBe(enable));
    await userEvent.keyboard(' ');
    await waitFor(() => expect(onSetEnabled).toHaveBeenCalledWith(true));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(onSetEnabled).toHaveBeenCalledTimes(2));
    expect(onSetEnabled).toHaveBeenLastCalledWith(true);
    expect(onToggle).not.toHaveBeenCalled();
    expect(row.getAttribute('aria-expanded')).toBe('false');
    await userEvent.keyboard('{Tab}');
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(row.getAttribute('aria-expanded')).toBe('false');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(row.getAttribute('aria-expanded')).toBe('true'));
    await userEvent.keyboard(' ');
    await waitFor(() => expect(row.getAttribute('aria-expanded')).toBe('false'));
    expect(onToggle).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: "Actions for interface 's7-1'" }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Enable' }));
    expect(onSetEnabled).toHaveBeenCalledWith(true);
    expect(onToggle).toHaveBeenCalledTimes(2);
    view.rerender(wrap(<Card enabled status="Connected" />));
    expect(screen.getByText('Connected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Disable .*s7-1$/, pressed: true }));
    expect(onSetEnabled).toHaveBeenLastCalledWith(false);
    expect(onToggle).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: "Actions for interface 's7-1'" }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disable' }));
    expect(onSetEnabled).toHaveBeenLastCalledWith(false);
    expect(onToggle).toHaveBeenCalledTimes(2);
    view.rerender(wrap(<Card status="Connected" />));
    expect(screen.queryByText('Connected')).toBeNull();
    expect(screen.queryByText('Not enabled')).toBeNull();
  });

  it('fills the power toggle from connection status while preserving enablement and size', async () => {
    const onSetEnabled = vi.fn();
    const card = (enabled: boolean, status: string) => wrap(<InterfaceCard iface={{ ...empty, enabled }} status={status} expanded={false} overLimitSignals={[]}
      onToggle={() => {}} onSetEnabled={onSetEnabled} onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />);
    const view = render(card(false, 'Stopped'));
    const button = screen.getByTestId('connect-interface-power');
    expect(button.querySelector('[data-testid="PowerSettingsNewIcon"]')).toBeTruthy();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe('Enable S7 s7-1');
    // Finish CSS transitions before reading the toggle's filled surface and ink.
    await finishPowerColor(button);
    expect(getComputedStyle(button).backgroundColor).toBe(cssColor(ISA_RED));
    expect(getComputedStyle(button).color).toBe(cssColor(ON_ACCENT));
    expect(getComputedStyle(button).width).toBe('24px');
    expect(getComputedStyle(button).height).toBe('24px');
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(getComputedStyle(screen.getByTestId('connect-interface-status')).color).toBe(cssColor(INK_LOW));
    fireEvent.click(button);
    expect(onSetEnabled).toHaveBeenCalledWith(true);
    view.rerender(card(true, 'Connected'));
    // The enabled-state CSS transition has finished.
    await finishPowerColor(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('Disable S7 s7-1');
    expect(getComputedStyle(button).backgroundColor).toBe(cssColor(ISA_GREEN));
    expect(getComputedStyle(button).color).toBe(cssColor(ON_ACCENT));
    fireEvent.click(button);
    expect(onSetEnabled).toHaveBeenLastCalledWith(false);
    view.rerender(card(true, 'Connecting'));
    // The connecting-state CSS transition has finished.
    await finishPowerColor(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(getComputedStyle(button).backgroundColor).toBe(cssColor(ISA_AMBER));
    expect(getComputedStyle(button).color).toBe(cssColor(ON_ACCENT));
    view.rerender(card(false, 'Connected'));
    await finishPowerColor(button);
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe('Enable S7 s7-1');
    expect(getComputedStyle(button).backgroundColor).toBe(cssColor(ISA_RED));
    expect(getComputedStyle(button).color).toBe(cssColor(ON_ACCENT));
  });

  it.each([
    { status: 'Connected', color: ISA_GREEN },
    { status: 'Connecting', color: ISA_AMBER },
    { status: 'Reconnecting', color: ISA_AMBER },
    { status: 'Error', color: ISA_RED },
    { status: 'Unreachable', color: ISA_RED },
    { status: 'SignalLimitExceeded', color: ISA_RED },
    { status: 'Stopped', color: ISA_RED },
    { status: 'UnknownStatus', color: ISA_RED },
    { status: '', color: ISA_RED },
    { status: undefined, color: ISA_RED },
  ].flatMap(testCase => [false, true].map(enabled => ({ ...testCase, enabled }))))(
    'returns the connection-state power fill for $status (enabled=$enabled)',
    ({ status, color, enabled }) => {
      expect(interfacePowerColor(status, enabled)).toBe(enabled ? color : ISA_RED);
    },
  );

  it.each([
    { status: 'Error', color: ISA_RED, powerColor: ISA_RED, label: 'Error', warning: true },
    { status: 'Unreachable', color: ISA_AMBER, powerColor: ISA_RED, label: 'Unreachable', warning: true },
    { status: 'Connected', color: ISA_GREEN, powerColor: ISA_GREEN, label: 'Connected', warning: false },
    { status: 'Connecting', color: INK_MID, powerColor: ISA_AMBER, label: 'Connecting...', warning: false },
    { status: 'Reconnecting', color: INK_MID, powerColor: ISA_AMBER, label: 'Connecting...', warning: false },
  ].flatMap(testCase => [false, true].map(dense => ({ ...testCase, dense }))))(
    'fills enabled $status power and shows status icons only for problems (dense=$dense)',
    async ({ status, color, powerColor, label, warning, dense }) => {
      render(wrap(<InterfaceCard iface={{ ...empty, enabled: true }} status={status} dense={dense}
        expanded={false} overLimitSignals={[]} onToggle={() => {}} onSetEnabled={() => {}}
        onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />));
      const power = screen.getByRole('button', { name: 'Disable S7 s7-1', pressed: true });
      await finishPowerColor(power);
      expect(getComputedStyle(power).color).toBe(cssColor(ON_ACCENT));
      expect(getComputedStyle(power).backgroundColor).toBe(cssColor(powerColor));
      if (status === 'Error' || status === 'Unreachable') {
        expect(getComputedStyle(power).backgroundColor).not.toBe(cssColor(ISA_GREEN));
      }
      const cell = screen.getByTestId('connect-interface-status');
      expect(screen.getByRole('button', { name: "Interface 's7-1'" }).contains(cell)).toBe(true);
      expect(screen.getAllByText(label)).toHaveLength(1);
      expect(getComputedStyle(cell).color).toBe(cssColor(color));
      expect(getComputedStyle(cell).flexShrink).toBe('0');
      if (warning) {
        const icon = cell.querySelector('[data-testid="WarningAmberIcon"]');
        expect(icon).toBeTruthy();
        expect(getComputedStyle(icon!).fontSize).toBe(`${ICON_SIZE.sm}px`);
      } else {
        expect(cell.querySelector('svg')).toBeNull();
      }
    },
  );

  it.each([false, true])('uses the existing updateInterface handler without changing expansion (expanded=%s)', async expanded => {
    let iface = { ...empty };
    let licenseState: LicenseStatus['state'] = 'LicensedCommunity';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
        status, headers: { 'Content-Type': 'application/json' },
      });
      if (url.endsWith(`/config/interfaces/${empty.id}`) && init?.method === 'PUT') {
        iface = JSON.parse(String(init.body));
        return json({ ok: true });
      }
      if (url.endsWith('/config/interfaces')) return json([iface]);
      if (url.endsWith('/health')) return json({ status: 'ok' });
      if (url.endsWith('/license/status')) return json({
        state: licenseState, gatewayAllowed: true, maxSignals: 20, admittedSignals: 0,
        effectiveNow: '2026-11-08T12:00:00Z', overLimitSignals: [],
      });
      if (url.endsWith('/config/mirrors') || url.endsWith('/config/mappings')) return json([]);
      return json({}, 404);
    }));
    await act(async () => {
      await connectToServer();
      await fetchLicenseStatus(getConnectSnapshot().serverUrl);
    });
    const lpm = new LeftPanelManager();
    lpm.open('connect', 360);
    const panelViewer = {
      ...viewer, leftPanelManager: lpm, loadTrust: { trusted: true }, lastLoadResult: null,
      getPlugin: () => undefined,
    } as unknown as RVViewer;
    render(wrap(<RVViewerProvider value={panelViewer}><ConnectPanel /></RVViewerProvider>));
    const title = screen.getByText('CONNECT', { exact: true });
    expect(title).toBeTruthy();
    expect(screen.getByRole('button', { name: 'CONNECT settings' })).toBeTruthy();
    expect(screen.queryByText('License required')).toBeNull();
    const host = screen.getByTitle(getConnectSnapshot().serverUrl);
    expect(host.textContent).toContain('Gateway connected');
    expect(title.parentElement?.parentElement?.contains(host)).toBe(true);
    const header = screen.getByRole('button', { name: 'Close' }).parentElement;
    expect(header?.contains(host)).toBe(true);
    expect(header?.contains(screen.getByRole('button', { name: 'CONNECT settings' }))).toBe(true);
    const row = screen.getByRole('button', { name: "Interface 's7-1'" });
    expect(row.getAttribute('aria-expanded')).toBe('true');
    if (!expanded) fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe(String(expanded));
    // The call-through mock captures the real updateInterface operation dispatched by the click.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Enable .*s7-1$/, pressed: false }));
      await vi.mocked(updateInterface).mock.results[0].value;
    });
    expect(iface.enabled).toBe(true);
    expect(updateInterface).toHaveBeenCalledOnce();
    expect(updateInterface).toHaveBeenCalledWith('s7-1', { enabled: true });
    expect(row.getAttribute('aria-expanded')).toBe(String(expanded));
    expect(screen.queryByText('Not enabled')).toBeNull();
    licenseState = 'Unlicensed';
    await act(async () => { await fetchLicenseStatus(getConnectSnapshot().serverUrl); });
    expect(screen.getByTestId('register-connect-card')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Register free' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'License required' })).toBeNull();
    expect(screen.getByRole('button', { name: 'CONNECT settings (license needs attention)' })).toBeTruthy();
  });

  it('labels SEW UDP by its preset while keeping generic UDP distinct', () => {
    expect(interfaceTypeLabel({ ...empty, type: 'Udp', id: 'sew-udp-1' })).toBe('SEW UDP');
    expect(interfaceTypeLabel({ ...empty, type: 'Udp', preset: 'SEW-UDP' })).toBe('SEW UDP');
    expect(interfaceTypeLabel({ ...empty, type: 'Udp', catalogKey: 'Udp:SEW-UDP' })).toBe('SEW UDP');
    expect(interfaceTypeLabel({ type: 'Udp', preset: 'SEW-UDP', label: 'SEW MOVI-C (UDP)', description: '', defaults: {} })).toBe('SEW UDP');
    expect(interfaceTypeLabel('Udp')).toBe('UDP (binary telegram)');
    render(wrap(<InterfaceCard iface={{ ...empty, type: 'Udp', id: 'sew-udp-1' }} expanded={false} overLimitSignals={[]}
      onToggle={() => {}} onSetEnabled={() => {}} onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />));
    expect(screen.getByText('SEW UDP')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Enable SEW UDP sew-udp-1', pressed: false })).toBeTruthy();
    expect(screen.queryByText('0 signals')).toBeNull();
    const iface: ConnectInterface = { ...empty, id: 'udp-1', type: 'Udp', preset: 'SEW-UDP' };
    const candidates = collectWriteGateCandidates({
      ...getConnectSnapshot(), state: 'connected', gatewayUnreachable: false, interfaces: [iface],
      interfaceStatus: { 'udp-1': { status: 'Connected', writesBlockedByGate: 1 } },
    });
    expect(candidates[0]?.target).toBe('SEW UDP');
  });

  it.each([
    ['Connected', 'Connected'], ['Connecting', 'Connecting...'], ['Reconnecting', 'Connecting...'],
    ['Unreachable', 'Unreachable'], ['Error', 'Error'],
  ])('shows %s with an icon only for problems and Disabled without an icon otherwise', (status, label) => {
    const card = (enabled: boolean) => wrap(<InterfaceCard iface={{ ...empty, enabled }} status={status} expanded={false} overLimitSignals={[]}
      onToggle={() => {}} onSetEnabled={() => {}} onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />);
    const view = render(card(false));
    expect(screen.queryByText(label)).toBeNull();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(screen.getByTestId('connect-interface-status').querySelector('svg')).toBeNull();
    view.rerender(card(true));
    expect(screen.queryByText('Disabled')).toBeNull();
    expect(screen.getByText(label)).toBeTruthy();
    const cell = screen.getByTestId('connect-interface-status');
    if (status === 'Error' || status === 'Unreachable') {
      expect(cell.querySelector('[data-testid="WarningAmberIcon"]')).toBeTruthy();
    } else {
      expect(cell.querySelector('svg')).toBeNull();
    }
    if (status === 'Connected' || status === 'Connecting' || status === 'Reconnecting') {
      expect(interfaceStatusColor(status, true)).toBe(status === 'Connected' ? ISA_GREEN : INK_MID);
    }
  });

  it('preserves model-managed restrictions on enablement', () => {
    const onSetEnabled = vi.fn();
    render(wrap(<InterfaceCard iface={{ ...empty, type: 'FMI' }} expanded={false} overLimitSignals={[]}
      onToggle={() => {}} onSetEnabled={onSetEnabled} onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />));
    const enable = screen.getByRole('button', { name: `Enable ${interfaceTypeLabel('FMI')} s7-1`, pressed: false }) as HTMLButtonElement;
    expect(enable.disabled).toBe(true);
    fireEvent.click(enable);
    expect(onSetEnabled).not.toHaveBeenCalled();
  });

  it('keeps a long endpoint on its own line with full text available', () => {
    const endpoint = `mqtt://broker.example/${'long-path/'.repeat(30)}`;
    render(wrap(<InterfaceCard iface={{ ...empty, type: 'MQTT', brokerUrl: endpoint }} expanded={false} overLimitSignals={[]}
      onToggle={() => {}} onSetEnabled={() => {}} onBrowse={() => {}} onImport={() => {}} onEdit={() => {}} onDelete={() => {}} />));
    const label = screen.getByText(endpoint);
    expect(label.getAttribute('title')).toBe(endpoint);
    expect(screen.getByRole('button', { name: "Interface 's7-1'" }).contains(label)).toBe(false);
  });

  it.each(['S7', 'Udp'] as const)('offers one filled add for %s that opens the manual dialog directly (R-ADD, plan-2701)', async type => {
    render(list({ ...empty, type }));
    expect(screen.getByText('No signals configured.')).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add signal…' });
    expect(screen.getAllByRole('button', { name: 'Add signal…' })).toHaveLength(1);
    expect(add.hasAttribute('data-rv-add-action')).toBe(true);
    expect(add.closest('.rv-add-action-row')).toBeTruthy();
    expect(add.classList.contains('MuiButton-contained')).toBe(true);
    // One way only: no menu in between.
    expect(add.hasAttribute('aria-haspopup')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Browse signals...' })).toBeNull();
    fireEvent.click(add);
    // After the fallback commit starts lazy(), await its import; act flushes the retry and dialog initialization effects.
    await act(async () => { await import('../src/core/hmi/SignalEditDialog'); });
    expect(screen.getByTestId('rv-signal-address-input')).toBeTruthy();
    expect(screen.getByText('Examples: %I0.0')).toBeTruthy();
    expect(screen.getByText('%I0.0')).toBeTruthy();
  });

  it('offers Browse first in the add menu when the interface supports discovery', () => {
    const browse = vi.fn();
    render(list({ ...empty, type: 'CtrlX' }, false, browse));
    expect(screen.getByText('No signals configured.')).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add signal…' });
    expect(add.classList.contains('MuiButton-contained')).toBe(true);
    expect(add.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.click(add);
    const items = screen.getAllByRole('menuitem').map(item => item.textContent);
    expect(items).toEqual(['Browse signals...', 'Add signal']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse signals...' }));
    expect(browse).toHaveBeenCalledOnce();
  });

  it('puts the outlined add at the end of a non-empty signal list, and no add in the options menu', () => {
    render(list({ ...empty, signals: [{ name: 'Start', type: 'PLCOutputBool', protocolAddress: '%I0.0', record: false }] }));
    const add = screen.getByRole('button', { name: 'Add signal…' });
    expect(add.hasAttribute('data-rv-add-action')).toBe(true);
    expect(add.classList.contains('MuiButton-outlined')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: "Signal options for 's7-1'" }));
    expect(screen.queryByRole('menuitem', { name: 'Add signal' })).toBeNull();
  });

  it('shows the empty signal hint and primary AddActionButton above existing empty topic groups', async () => {
    const browse = vi.fn();
    render(list({ ...empty, type: 'MQTT', enabled: true,
      topics: [{ topic: 'rv/empty', mode: 'ProcessImage', signals: [] }],
    }, false, browse));
    const hint = screen.getByText('No signals configured.');
    const action = screen.getByRole('button', { name: 'Add signal…' });
    expect(action.hasAttribute('data-rv-add-action')).toBe(true);
    expect(action.closest('.rv-add-action-row')).toBeTruthy();
    expect(getComputedStyle(hint).display).not.toBe('none');
    expect(getComputedStyle(action).display).not.toBe('none');
    expect(action.classList.contains('MuiButton-contained')).toBe(true);
    const group = await screen.findByText('rv/empty', {}, { timeout: 2000 });
    expect(getComputedStyle(group).display).not.toBe('none');
    expect(hint.getBoundingClientRect().top).toBeLessThan(group.getBoundingClientRect().top);
    expect(action.getBoundingClientRect().bottom).toBeLessThanOrEqual(group.getBoundingClientRect().top);
    expect(screen.getByRole('button', { name: "Topic settings for 'rv/empty'" })).toBeTruthy();
    fireEvent.click(action);
    expect(browse).toHaveBeenCalledOnce();
  });

  it.each([
    { description: 'legacy preset ID', identity: { id: 'sew-udp-1' } },
    { description: 'explicit preset', identity: { id: 'udp-1', preset: 'SEW-UDP' } },
    { description: 'catalog key', identity: { id: 'udp-1', catalogKey: 'Udp:SEW-UDP' } },
  ].flatMap(testCase => [false, true].map(supportsDiscovery => ({ ...testCase, supportsDiscovery }))))(
    'offers SEW import first in the one add menu, Add signal kept ($description, discovery: $supportsDiscovery)',
    async ({ identity, supportsDiscovery }) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ types: [
        { type: 'Udp', label: 'UDP (binary telegram)', defaults: {}, signals: { ...schema, supportsDiscovery } },
      ] }), { headers: { 'Content-Type': 'application/json' } })));
      await fetchInterfaceTypes();
      const onBrowse = vi.fn();
      const onImport = vi.fn();
      render(list({ ...empty, type: 'Udp', ...identity }, false, onBrowse, onImport));
      expect(screen.queryByRole('button', { name: 'Browse signals...' })).toBeNull();
      const primary = screen.getByRole('button', { name: 'Add signal…' });
      expect(primary.classList.contains('MuiButton-contained')).toBe(true);
      fireEvent.click(primary);
      // Protocol-dependent ways as before: SEW import first, Browse only with discovery, manual add last.
      expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
        'Import SEW symbol table...', ...(supportsDiscovery ? ['Browse signals...'] : []), 'Add signal']);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Import SEW symbol table...' }));
      expect(onImport).toHaveBeenCalledOnce();
      expect(onBrowse).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Add signal…' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add signal' }));
      // After the fallback commit starts lazy(), await its import; act flushes the retry and dialog initialization effects.
      await act(async () => { await import('../src/core/hmi/SignalEditDialog'); });
      expect(screen.getByTestId('rv-signal-address-input')).toBeTruthy();
    },
  );

  it('separates loading from the empty state', () => {
    render(list(empty, true));
    expect(screen.getByText('Loading signals...')).toBeTruthy();
    expect(screen.queryByText('No signals configured.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add signal…' })).toBeNull();
  });

  it('keeps active filters visible and clears a no-match result', async () => {
    localStorage.setItem('rv-connect-filter:s7-1', JSON.stringify({
      text: 'missing', active: 'all', types: [], connected: 'all', binding: 'all', recorded: 'all',
    }));
    render(list({ ...empty, signals: [{ name: 'Start', type: 'PLCOutputBool', protocolAddress: '%I0.0', record: false }] }));
    expect(screen.getByText('No matching signals.')).toBeTruthy();
    expect(screen.getByText('Search: missing')).toBeTruthy();
    expect(screen.getByText('Used by model: 0').closest('button')).toBeTruthy();
    expect(screen.getByText('Linked in Planner: 0').closest('button')).toBeTruthy();
    // resetFilter commits the cleared filter state during the click.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear filters' })); });
    expect(screen.queryByText('No matching signals.')).toBeNull();
    expect(screen.queryByText('Search: missing')).toBeNull();
  });

  it('keeps the outlined add when a filter hides every signal (plan-2701 review fix 5)', () => {
    localStorage.setItem('rv-connect-filter:s7-1', JSON.stringify({
      text: 'missing', active: 'all', types: [], connected: 'all', binding: 'all', recorded: 'all',
    }));
    render(list({ ...empty, signals: [{ name: 'Start', type: 'PLCOutputBool', protocolAddress: '%I0.0', record: false }] }));
    expect(screen.getByText('No matching signals.')).toBeTruthy();
    // Zero filter hits, one signal configured: exactly one add, outlined (the collection is not empty).
    const adds = screen.getAllByRole('button', { name: 'Add signal…' });
    expect(adds).toHaveLength(1);
    expect(adds[0].classList.contains('MuiButton-outlined')).toBe(true);
    expect(adds[0].classList.contains('MuiButton-contained')).toBe(false);
  });

  it('keeps the filled add when the interface has no signals even with a filter set (plan-2701 review fix 5)', () => {
    localStorage.setItem('rv-connect-filter:s7-1', JSON.stringify({
      text: 'missing', active: 'all', types: [], connected: 'all', binding: 'all', recorded: 'all',
    }));
    render(list(empty));
    const adds = screen.getAllByRole('button', { name: 'Add signal…' });
    expect(adds).toHaveLength(1);
    expect(adds[0].classList.contains('MuiButton-contained')).toBe(true);
  });

  it('keeps missing interface signals visible beside an empty configured signal list', () => {
    reconcileInterfaces([{ name: 'Start', localName: 'Start', type: 'PLCOutputBool', path: 'Root/Start' }], [empty.id]);
    render(wrap(<><ConnectAutoMapSection iface={empty} /><SignalListView iface={empty} overLimitSignals={[]} /></>));
    expect(screen.getByText('No signals configured.')).toBeTruthy();
    expect(screen.getByTestId('reconcile-badge').textContent).toBe('0 of 1 mapped');
    fireEvent.click(screen.getByRole('button', { name: 'Missing from interface: 1' }));
    expect(screen.getByText('Start')).toBeTruthy();
  });

  it('opens address import through the Addresses menu using the existing test ID', () => {
    render(wrap(<ConnectAutoMapSection iface={empty} />));
    fireEvent.click(screen.getByRole('button', { name: 'Addresses' }));
    fireEvent.click(screen.getByTestId('connect-import-address-table'));
    expect(screen.getByTestId('address-table-import-dialog')).toBeTruthy();
    expect(screen.getByText('Import address table — s7-1')).toBeTruthy();
  });
});


it('shows only signal readouts when the Connect panel is read-only, even when its panel is explicitly reopened', async () => {
  setViewLockPolicy({ readOnlyConnect: true, panels: { 'signal-list': true, 'connect-panel': true } });
  const lpm = new LeftPanelManager(); lpm.open('connect', 360);
  const panelViewer = {
    ...viewer, leftPanelManager: lpm, loadTrust: { trusted: true }, lastLoadResult: null,
    getPlugin: () => undefined,
  } as unknown as RVViewer;
  const iface = { ...empty, signals: [{ name: 'Readout', type: 'PLCOutputBool', protocolAddress: '', record: false }] } as ConnectInterface;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([iface]), { headers: { 'Content-Type': 'application/json' } })));
  await fetchInterfaces();
  const { container } = render(wrap(<RVViewerProvider value={panelViewer}><ConnectPanel /></RVViewerProvider>));
  expect(screen.getByText('Readout: \u2014')).toBeTruthy();
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['Close']);
  expect(container.querySelector('input')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});

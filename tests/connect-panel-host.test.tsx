// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import React, { lazy, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AiSetupChecklist } from '../src/core/hmi/AiSetupChecklist';
import { ConnectToolbarButton } from '../src/plugins/connect-plugin';
import { ISA_AMBER } from '../src/core/hmi/isa-colors';
import { CONNECT_OPEN_PANEL_COMMAND, ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { _setLicenseSnapshotForTests, clearLicenseStatus } from '../src/core/hmi/license-store';
import { _store, requestConnectLicenseOptions } from '../src/core/hmi/connect-state';
import { RVViewerProvider, useViewer } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { LazyPanelBoundary } from '../src/core/hmi/LazyPanelBoundary';
import * as connect from '../src/core/hmi/connect-store';
import { markConnectPanelCommitted, resetConnectPanelReadinessForTests, whenConnectPanelCommitted } from '../src/core/hmi/connect-panel-readiness';
import { ConnectPanelHost as Host, preloadConnectPanel, setConnectPanelLoaderForTests } from '../src/core/hmi/ConnectPanelHost';
import type { RVViewer } from '../src/core/rv-viewer';

vi.mock('../src/core/hmi/connect-state', async (original) => {
  const actual = await original<typeof import('../src/core/hmi/connect-state')>();
  return {
    ...actual,
    ensureInterfaceTypes: vi.fn(async () => undefined),
    reloadConnectBridges: vi.fn(actual.reloadConnectBridges),
    requestConnectInterfaceEdit: vi.fn(actual.requestConnectInterfaceEdit),
  };
});
vi.mock('../src/core/hmi/ViewportFrame', () => ({ ViewportFrame: () => <div /> }));

const actual = await vi.importActual<typeof import('../src/core/hmi/ConnectPanel')>(
  '../src/core/hmi/ConnectPanel',
);
const { ConnectPlugin } = await import('../src/plugins/connect-plugin');
const { RecordingHmiShell } = await import('../src/core/hmi/App');
const recording = await import('../src/core/engine/rv-recording-hmi');
const { UIPluginRegistry } = await import('../src/core/rv-ui-registry');
await Promise.all([
  import('../src/core/hmi/ConnectFileSection'),
  import('../src/core/hmi/ConnectWriteSeatNotice'),
  import('../src/core/hmi/connect-performance-summary'),
]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Only the implementation chunk is substituted. The host, boundary, store and
// edit request API are real. The fixture consumes the request as the real panel does.
function TestPanel() {
  const viewer = useViewer();
  const panel = useSyncExternalStore(viewer.leftPanelManager.subscribe, viewer.leftPanelManager.getSnapshot);
  const snap = useSyncExternalStore(connect.subscribeConnectStore, connect.getConnectSnapshot);
  const [editing, setEditing] = useState<string | null>(null);
  useLayoutEffect(() => { markConnectPanelCommitted(); }, []);
  useEffect(() => {
    if (!snap.editInterfaceId) return;
    setEditing(snap.editInterfaceId);
    connect.requestConnectInterfaceEdit(null);
  }, [snap.editInterfaceId]);
  if (panel.activePanel !== 'connect') return null;
  return <div data-testid="test-connect-panel">{editing && <div role="dialog" aria-label={`Edit ${editing}`} />}</div>;
}

let gate: ReturnType<typeof deferred<{ ConnectPanel: typeof TestPanel }>>;
let imported: ReturnType<typeof deferred<void>>;
let imports: ReturnType<typeof vi.fn>;
let viewer: RVViewer;
let interfaces: connect.ConnectInterface[];
const releases: (() => void)[] = [];

beforeEach(async () => {
  localStorage.clear();
  connect._resetConnectStore();
  resetConnectPanelReadinessForTests();
  vi.clearAllMocks();
  interfaces = [];
  gate = deferred();
  imported = deferred();
  imports = vi.fn(() => { imported.resolve(); return gate.promise; });
  setConnectPanelLoaderForTests(imports as never);
  viewer = {
    leftPanelManager: new LeftPanelManager(), signalStore: null, registry: null,
    loadTrust: { trusted: true }, lastLoadResult: null, getPlugin: () => undefined,
  } as unknown as RVViewer;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.endsWith('/health') ? { status: 'ok', version: '1.0.0', build: 1 }
      : url.endsWith('/config/interfaces') ? interfaces
      : /\/config\/(mirrors|mappings)$/.test(url) ? []
      : url.endsWith('/interface-types') ? { types: [{ type: 'MQTT', label: 'MQTT', description: '', defaults: {} }] }
      : url.includes('/status') ? { interfaces: [] } : null;
    return new Response(body === null ? '' : JSON.stringify(body), {
      status: body === null ? 404 : 200, headers: { 'Content-Type': 'application/json' },
    });
  }));
});
afterEach(() => {
  cleanup();
  clearLicenseStatus();
  for (const release of releases.splice(0)) release();
  connect._resetConnectStore();
  resetConnectPanelReadinessForTests();
  setConnectPanelLoaderForTests(null);
  vi.unstubAllGlobals();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});
function mount() { return render(<RVViewerProvider value={viewer}><Host /></RVViewerProvider>); }
async function open() { await act(async () => { viewer.leftPanelManager.open('connect', 360); }); }
async function close() { await act(async () => { viewer.leftPanelManager.close('connect'); }); }
async function loaded() {
  await act(async () => { gate.resolve({ ConnectPanel: TestPanel }); await gate.promise; });
}
async function realPanelChildrenCommitted() {
  await act(async () => {
    await Promise.all([
      import('../src/core/hmi/ConnectFileSection'),
      import('../src/core/hmi/ConnectWriteSeatNotice'),
      import('../src/core/hmi/connect-performance-summary'),
    ]);
  });
}
function editConsumed() {
  if (connect.getConnectSnapshot().editInterfaceId === null) return Promise.resolve();
  return new Promise<void>(resolve => {
    let unsubscribe = () => {};
    const ready = () => {
      if (connect.getConnectSnapshot().editInterfaceId !== null) return;
      unsubscribe(); resolve();
    };
    unsubscribe = connect.subscribeConnectStore(ready); releases.push(unsubscribe); ready();
  });
}
async function connected() {
  await act(async () => {
    connect.setServerUrl('http://127.0.0.1:59999');
    await connect.connectToServer();
  });
  expect(connect.getConnectSnapshot().state).toBe('connected');
}

describe('ConnectPanelHost boot and preload', () => {
  it.each(['ui', 'mcp'] as const)('opens each explicit section through the same command for %s', async origin => {
    ensureConnectCommandsRegistered();
    for (const section of ['register', 'license'] as const) {
      const result = await commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, { section }, { origin, viewer });
      expect(result).toMatchObject({ ok: true, value: { opened: true } });
      expect(connect.getConnectSnapshot().optionsRequest?.section).toBe(section);
    }
    const before = connect.getConnectSnapshot().optionsRequest;
    expect(await commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, { section: 'unknown' }, { origin, viewer }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: 'Unknown CONNECT settings section.' });
    expect(connect.getConnectSnapshot().optionsRequest).toBe(before);
  });
  it('clears a pending settings request when changing server', () => {
    requestConnectLicenseOptions();
    connect.setServerUrl('http://different-server:5100');
    expect(connect.getConnectSnapshot().optionsRequest).toBeNull();
  });

  it.each(['register', 'license'])('refuses an unavailable panel for %s and clears any pending settings request', async section => {
    ensureConnectCommandsRegistered();
    requestConnectLicenseOptions();
    const result = await commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, { section },
      { origin: 'ui', viewer: { ...viewer, leftPanelManager: undefined } as unknown as RVViewer });
    expect(result).toMatchObject({ ok: false, kind: 'disabled', reason: 'CONNECT panel is unavailable.' });
    expect(connect.getConnectSnapshot().optionsRequest).toBeNull();
  });

  it.each([null, undefined])('accepts section %s as ordinary panel navigation', async section => {
    ensureConnectCommandsRegistered();
    const result = await commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, { section }, { origin: 'ui', viewer });
    expect(result).toMatchObject({ ok: true, value: { opened: true } });
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBe('connect');
    expect(connect.getConnectSnapshot().optionsRequest).toBeNull();
  });

  it('the warning indicator opens the unmounted CONNECT panel at the top card and focuses Email', async () => {
    const status = { state: 'Unlicensed', gatewayAllowed: false, maxSignals: 0, admittedSignals: 0,
      effectiveNow: '2026-11-25T12:00:00Z', overLimitSignals: [] } as const;
    const previousFetch = fetch;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/license/status')
        ? Promise.resolve(new Response(JSON.stringify(status), { headers: { 'Content-Type': 'application/json' } }))
        : previousFetch(input, init)));
    _store.set({ state: 'error' });
    _setLicenseSnapshotForTests({ status: { ...status, overLimitSignals: [] }, supported: true });
    ensureConnectCommandsRegistered();
    const execute = vi.spyOn(commandRegistry, 'execute');
    const openWindow = vi.spyOn(window, 'open');
    render(<RVViewerProvider value={viewer}>
      <ConnectToolbarButton viewer={viewer} />
      <Host />
    </RVViewerProvider>);
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBeNull();
    expect(screen.getByText('Register')).toHaveTextContent(/^Register$/);
    expect(screen.getByText('Register')).toHaveStyle({ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
    expect(getComputedStyle(screen.getByTestId('connect-status-dot')).backgroundColor).toBe('rgb(255, 167, 38)');
    expect(ISA_AMBER).toBe('#ffa726');
    fireEvent.click(screen.getByRole('button', { name: 'CONNECT is not registered - register free' }));
    expect(execute).toHaveBeenCalledWith(CONNECT_OPEN_PANEL_COMMAND, { section: 'register' }, { origin: 'ui', viewer });
    await imported.promise;
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBe('connect');
    expect(connect.getConnectSnapshot().optionsRequest?.section).toBe('register');
    expect(screen.queryByRole('link', { name: 'Register CONNECT' })).toBeNull();
    expect(screen.queryByText('External registration hint')).toBeNull();
    await act(async () => { gate.resolve(actual); await gate.promise; });
    await realPanelChildrenCommitted();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Email' })));
    expect(screen.queryByText('CONNECT Settings')).toBeNull();
    const card = screen.getByTestId('register-connect-card');
    expect(Array.from(card.querySelectorAll('[target="_blank"]'), link => link.getAttribute('href')))
      .toEqual(['https://realvirtual.io/en/terms/', 'https://realvirtual.io/en/privacy/']);
    expect(openWindow).not.toHaveBeenCalled();
    // Repeated clicks focus the same card even when the panel is already open.
    act(() => { screen.getByRole('button', { name: 'CONNECT is not registered - register free' }).focus(); });
    fireEvent.click(screen.getByRole('button', { name: 'CONNECT is not registered - register free' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Email' })));
    expect(connect.getConnectSnapshot().optionsRequest).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'I have a license key...' }));
    expect(execute).toHaveBeenCalledWith(CONNECT_OPEN_PANEL_COMMAND, { section: 'license', activate: true }, { origin: 'ui', viewer });
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Activate realvirtual CONNECT' })).toBeTruthy());
  });

  it('renders the registration card without a callback and suppresses legacy links and hints', () => {
    render(<AiSetupChecklist rows={[{ id: 'registration', group: 'tab', state: 'missing', title: 'CONNECT is not registered', registrationAction: 'register',
      nextStep: 'External registration hint', link: { label: 'Register CONNECT', href: 'https://example.com/register' } }]} />);
    expect(screen.getByRole('textbox', { name: 'Email' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Register free' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Register CONNECT' })).toBeNull();
    expect(screen.queryByText('External registration hint')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Register…' })).toBeNull();
  });

  it('keeps the feature-not-included row unchanged', () => {
    render(<AiSetupChecklist rows={[{ id: 'registration', group: 'tab', state: 'missing',
      title: 'Your licence does not include the AI window', nextStep: 'Contact realvirtual to add AI to your licence, then check again.' }]} />);
    expect(screen.queryByRole('button', { name: 'Register…' })).toBeNull();
    expect(screen.getByText('Contact realvirtual to add AI to your licence, then check again.')).toBeTruthy();
  });

  it('loads the real panel for a closed-panel edit request and consumes the request', async () => {
    interfaces = [{
      id: 'plc-1', type: 'MQTT', enabled: true, signals: [],
      brokerUrl: 'mqtt://plc-1:1883',
    }];
    mount();
    await connected();
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(connect.getConnectSnapshot().interfaces).toMatchObject([{ id: 'plc-1' }]);
    await act(async () => { connect.requestConnectInterfaceEdit('plc-1'); });
    expect(connect.getConnectSnapshot().editInterfaceId).toBe('plc-1');
    const consumed = editConsumed();
    await act(async () => {
      gate.resolve({ ConnectPanel: actual.ConnectPanel }); await gate.promise;
      await import('../src/core/hmi/ConnectPanel');
    });
    await act(async () => { await consumed; });
    expect(connect.getConnectSnapshot().editInterfaceId).toBeNull();
    // The real panel consumes requests while closed, then renders its dialog on open.
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBeNull();
    await open();
    await realPanelChildrenCommitted();
    const dialog = screen.getByRole('dialog', { name: 'Edit MQTT Interface' });
    expect((within(dialog).getByRole('textbox', { name: 'Broker URL' }) as HTMLInputElement).value)
      .toBe('mqtt://plc-1:1883');
    expect(connect.getConnectSnapshot().editInterfaceId).toBeNull();
    expect(vi.mocked(connect.requestConnectInterfaceEdit).mock.calls.filter(([id]) => id === null)).toHaveLength(1);
    expect(imports).toHaveBeenCalledTimes(1);
  });

  it('ensures interface types while unloaded, on state and availableTypes changes', async () => {
    mount();
    expect(connect.ensureInterfaceTypes).toHaveBeenCalledTimes(1);
    expect(imports).not.toHaveBeenCalled();
    await connected();
    const calls = vi.mocked(connect.ensureInterfaceTypes).mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    await act(async () => { await connect.fetchInterfaceTypes(); });
    expect(connect.ensureInterfaceTypes).toHaveBeenCalledTimes(calls + 1);
    expect(screen.queryByTestId('test-connect-panel')).toBeNull();
  });

  it('loads for a closed-panel edit request and consumes it exactly once', async () => {
    mount();
    expect(imports).not.toHaveBeenCalled();
    await act(async () => { connect.requestConnectInterfaceEdit('plc-1'); });
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    expect(connect.getConnectSnapshot().editInterfaceId).toBe('plc-1');
    const consumed = editConsumed();
    await loaded();
    await act(async () => { await consumed; });
    expect(connect.getConnectSnapshot().editInterfaceId).toBeNull();
    await open();
    expect(screen.getByRole('dialog', { name: 'Edit plc-1' })).toBeTruthy();
    await close();
    await open();
    expect(screen.getByRole('dialog', { name: 'Edit plc-1' })).toBeTruthy();
    expect(vi.mocked(connect.requestConnectInterfaceEdit).mock.calls.filter(([id]) => id === null)).toHaveLength(1);
  });

  it('connected preloads once without UI and loads bridges once before any panel mount', async () => {
    mount();
    await connected();
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    expect(connect.reloadConnectBridges).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('lazy-panel-loading')).toBeNull();
    expect(screen.queryByTestId('test-connect-panel')).toBeNull();
    await act(async () => { connect.setServerUrl(connect.getConnectSnapshot().serverUrl); });
    expect(imports).toHaveBeenCalledTimes(1);
    await loaded();
    expect(screen.queryByTestId('test-connect-panel')).toBeNull();
    await open();
    expect(screen.getByTestId('test-connect-panel')).toBeTruthy();
    expect(connect.reloadConnectBridges).toHaveBeenCalledTimes(1);
  });

  it('mounting the real implementation after connected preload does not reload bridges', async () => {
    mount();
    await connected();
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    expect(connect.reloadConnectBridges).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.mocked(connect.reloadConnectBridges).mock.results[0].value; });
    expect(connect.getConnectBridges()).toMatchObject({
      supported: true, mirrors: [], mappings: [],
    });
    const bridgeRequests = () => vi.mocked(fetch).mock.calls.filter(([input]) =>
      /\/config\/(mirrors|mappings)$/.test(String(input instanceof Request ? input.url : input)),
    );
    expect(bridgeRequests()).toHaveLength(2);
    await act(async () => {
      gate.resolve({ ConnectPanel: actual.ConnectPanel }); await gate.promise;
      await import('../src/core/hmi/ConnectPanel');
    });
    expect(screen.queryByText('CONNECT', { exact: true })).toBeNull();
    await open();
    await realPanelChildrenCommitted();
    expect(screen.getByText('CONNECT', { exact: true })).toBeTruthy();
    expect(connect.reloadConnectBridges).toHaveBeenCalledTimes(1);
    expect(bridgeRequests()).toHaveLength(2);
  });

  it.each(['pointerEnter', 'focus'] as const)('the real toolbar button preloads once on %s', async (event) => {
    const Button = new ConnectPlugin().slots.find((slot) => slot.slot === 'activity-bar')!.component;
    render(<RVViewerProvider value={viewer}><Host /><Button viewer={viewer} /></RVViewerProvider>);
    const button = screen.getByRole('button', { name: 'realvirtual CONNECT' });
    fireEvent[event](button);
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    fireEvent.pointerEnter(button);
    fireEvent.focus(button);
    await act(async () => { await Promise.resolve(); });
    expect(imports).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('lazy-panel-loading')).toBeNull();
    expect(screen.queryByTestId('test-connect-panel')).toBeNull();
    await loaded();
    expect(screen.queryByTestId('test-connect-panel')).toBeNull();
  });
});

describe('ConnectPanelHost import failures', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('hides a preload failure, shows an open failure and retries on reopen (F8)', async () => {
    mount();
    const preload = preloadConnectPanel();
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    await act(async () => { gate.reject(new Error('offline chunk')); await preload; });
    expect(screen.queryByTestId('lazy-panel-error')).toBeNull();
    await open();
    expect(screen.getByTestId('lazy-panel-error')).toBeTruthy();
    await close();
    expect(screen.queryByTestId('lazy-panel-error')).toBeNull();
    gate = deferred();
    imported = deferred();
    await open();
    await imported.promise; expect(imports).toHaveBeenCalledTimes(3);
    await loaded();
    expect(screen.getByTestId('test-connect-panel')).toBeTruthy();
    expect(screen.queryByTestId('lazy-panel-error')).toBeNull();
  });

  it('closing during loading hides both fallback and a subsequent rejection', async () => {
    mount();
    await open();
    expect(screen.getByTestId('lazy-panel-loading')).toBeTruthy();
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    await close();
    expect(screen.queryByTestId('lazy-panel-loading')).toBeNull();
    await act(async () => { gate.reject(new Error('late rejection')); await gate.promise.catch(() => {}); });
    expect(console.error).toHaveBeenCalled();
    expect(screen.queryByTestId('lazy-panel-error')).toBeNull();
    await expect(whenConnectPanelCommitted()).resolves.toBeUndefined();
  });

  it('LazyPanelBoundary still shows fallback and error when visible is omitted', async () => {
    const pending = deferred<{ default: typeof TestPanel }>();
    const Panel = lazy(() => pending.promise);
    render(<LazyPanelBoundary label="Other panel"><Panel /></LazyPanelBoundary>);
    expect(screen.getByTestId('lazy-panel-loading')).toBeTruthy();
    await act(async () => { pending.reject(new Error('other chunk')); await pending.promise.catch(() => {}); });
    expect(screen.getByTestId('lazy-panel-error')).toBeTruthy();
  });
});

it('the real RecordingHmiShell cannot acknowledge its first capture before the delayed panel commits', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  viewer = { ...viewer, uiRegistry: new UIPluginRegistry() } as RVViewer;
  viewer.leftPanelManager.open('connect', 360);
  recording._resetRecordingHmi();
  try {
    render(<RVViewerProvider value={viewer}><RecordingHmiShell /></RVViewerProvider>);
    await imported.promise; expect(imports).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('lazy-panel-loading')).toBeTruthy();
    let settled = false;
    const result = recording.captureHmiSettle(0).then((value) => { settled = true; return value; });
    await act(async () => { await vi.advanceTimersByTimeAsync(30); });
    expect(settled).toBe(false);
    await loaded();
    await act(async () => { await result; });
    expect(screen.getByTestId('test-connect-panel')).toBeTruthy();
    expect(settled).toBe(true);
    expect((await result).ackMs).toBeGreaterThanOrEqual(0);
  } finally {
    cleanup();
    recording._resetRecordingHmi();
  }
});

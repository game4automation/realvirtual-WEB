// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Profiler, type ComponentProps } from 'react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { Grow } from '@mui/material';
import { setConnectFileStatus, resetConnectFileStatus } from '../src/core/hmi/connect-file-status';
import { page } from 'vitest/browser';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { forceCompactViewport } from './helpers/compact-viewport';
import { ConnectPanel } from '../src/core/hmi/ConnectPanel';
import { _resetConnectStore, getConnectSnapshot, clearConnectWriteDrops, _store as connectStore, getConnectConfigPlanBase } from '../src/core/hmi/connect-state';
import type { ConnectInterface } from '../src/core/hmi/connect-types';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { getProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { configureDocumentLease, setConnectLeaseTransport, transitionConnectDocument, setConnectWebDocument, resetConnectDocumentLease, connectMutationRefusal } from '../src/core/hmi/connect-document-lease';
import { _setLicenseSnapshotForTests, clearLicenseStatus, type LicenseStatus } from '../src/core/hmi/license-store';
import { historianStore, __resetHistorianStore } from '../src/core/hmi/historian-store';
import { updateConnectWriteSeat, noteConnectRiskRefusal } from '../src/core/hmi/connect-write-seat';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { isEscapeClaimed } from '../src/core/hmi/window-stack';
import { isEditableEvent, keyEventBelongsToViewer } from '../src/core/engine/rv-selection-manager';
import { registerDockedWindow } from '../src/core/hmi/register-window';
import { getConnectBridgesOpen, registerConnectSubWindows, closeConnectWindows } from '../src/core/hmi/connect-window-openers';
import { panelOpeners, whenPanelHostReady } from '../src/core/hmi/panel-registry';
import { preloadWindowCommandsForTests } from './helpers/window-commands';
import { reportConnectWriteDrop, _setBridgesLocal, requestConnectBridgeReveal, getConnectBridges } from '../src/core/hmi/connect-state';
import { CONNECT_INTERFACE_CREATE_COMMAND } from '../src/core/hmi/connect-commands';
import { ConnectPlugin } from '../src/plugins/connect-plugin';
import { reconcileSignals } from '../src/core/import/rv-signal-reconcile';
import { markWriteGateReadOnly, _resetWriteGateStore } from '../src/core/hmi/connect-write-gate-store';
import { installFakeGateway } from './_connect-ops-fake-gateway';
import { fetchInterfaces } from '../src/core/hmi/connect-config-ops';
import { planFillAddresses } from '../src/core/import/rv-fill-addresses';
import { planAddressTableImportFor, planFillAddressesFromController, applyFillAddresses, applyAddressTableImport } from '../src/core/hmi/connect-signal-ops';

import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBadge } from '../src/core/hmi/rv-signal-badge';
import { getLoopProbeSnapshot, subscribeLoopProbe, observeLoopProbe } from '../src/core/hmi/connect-loop-probe';
import { getConnectOptionsWindow } from '../src/core/hmi/connect-options-window-store';
import { patchConnectPerformance } from '../src/core/hmi/connect-performance';
import { __setConnectDownloadsForTest, __resetConnectDownloadsForTest } from '../src/core/hmi/connect-downloads';
import { setSignalActivityIndicator } from '../src/core/hmi/signal-activity-indicator-store';
import { enterRecordingHmi, exitRecordingHmi } from '../src/core/engine/rv-recording-hmi';
import { getSignalRowLabel } from './helpers/signal-row-label';
import { FS_PX, ICON_SIZE, INK_MID, ROW_HOVER } from '../src/core/hmi/shared-sx';
import { ISA_AMBER } from '../src/core/hmi/isa-colors';
import { LS_KEY_CONNECT_PANEL_WIDTH } from '../src/core/hmi/layout-constants';
import { getSignalDisplaySettings, setChipVariant } from '../src/core/hmi/signal-display-store';

const gateway = vi.hoisted(() => ({
  snapshot: null as ReturnType<typeof getConnectSnapshot> | null,
  configNotice: { pending: false },
}));
const addressSources = vi.hoisted(() => ({
  fill: vi.fn(), import: vi.fn(), applyFill: vi.fn(), applyImport: vi.fn(),
}));
vi.mock('../src/core/hmi/connect-signal-ops', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-signal-ops')>(),
  planFillAddressesFromController: addressSources.fill, planAddressTableImportFor: addressSources.import,
  applyFillAddresses: addressSources.applyFill, applyAddressTableImport: addressSources.applyImport,
}));
const ASYNC_TIMEOUT_MS = 5000;
vi.setConfig({ testTimeout: 15000, hookTimeout: 30000 });

async function withDeadline<T>(promise: PromiseLike<T>, label: string, timeout = ASYNC_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve(promise), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not finish within ${timeout} ms`)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

function findSignalRowLabel(name: string) {
  return waitFor(() => getSignalRowLabel(name), { timeout: ASYNC_TIMEOUT_MS });
}

const rowProbe = {
  renders: new Map<string, number>(), commits: new Map<string, number>(),
};
// An async importOriginal factory deadlocks on SignalBadge ->
// rv-reference-display -> SignalBadge before any hook or test can run.
// Follow component-section-slot-model: autospy, then importActual in beforeAll.
vi.mock('../src/core/hmi/rv-signal-badge', { spy: true });
vi.mock('../src/core/hmi/connect-loop-probe', { spy: true });
let ActualSignalBadge: typeof SignalBadge;

// Seed response-time data while keeping the real summary and its navigation buttons.
const probeSnapshot: ReturnType<typeof getLoopProbeSnapshot> = {
  starting: false, checking: false, error: null, statusError: null, supported: true,
  serverUrl: 'http://compact-fix.test:5100',
  draft: { outSignal: 'Signal_0', inSignal: 'Signal_1', samples: '10', pauseMs: '100', timeoutMs: '2000' },
  status: {
    state: 'done', reason: null, outSignal: 'Signal_0', inSignal: 'Signal_1', requested: 10,
    completed: 10, samples: 10, timeouts: 0, meanMs: 2, minMs: 1, maxMs: 3, p95Ms: 3,
  },
};

const releases: (() => void)[] = [];
let restoreViewport = () => {};
beforeAll(async () => {
  const actual = await withDeadline(vi.importActual<typeof import('../src/core/hmi/rv-signal-badge')>(
    '../src/core/hmi/rv-signal-badge',
  ), 'Load the original signal badge', 20000);
  ActualSignalBadge = actual.SignalBadge;
  await withDeadline(preloadWindowCommandsForTests(), 'Preload window commands');
  await withDeadline(import('../src/core/hmi/connect-performance-summary'), 'Load the real performance summary');
});
vi.mock('../src/core/hmi/connect-state', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return { ...actual, getConnectSnapshot: () => gateway.snapshot ?? actual.getConnectSnapshot(),
    getConnectConfigNotice: () => gateway.configNotice,
  };
});

beforeEach(async () => {
  await withDeadline(page.viewport(1600, 900), 'Set the desktop viewport');
  for (const mock of [addressSources.fill, addressSources.import, addressSources.applyFill, addressSources.applyImport]) mock.mockReset();
  gateway.snapshot = null;
  gateway.configNotice = { pending: false };
  _resetConnectStore();
  clearLicenseStatus();
  clearConnectWriteDrops();
  __resetHistorianStore();
  _resetWriteGateStore();
  resetConnectFileStatus();
  localStorage.clear();
  restoreViewport = forceCompactViewport(false);
  releases.push(restoreViewport);
  __resetConnectDownloadsForTest();
  setSignalActivityIndicator(false);
  rowProbe.renders.clear();
  rowProbe.commits.clear();
  // Count real badge work without changing the memoized signal-row component.
  vi.mocked(SignalBadge).mockImplementation((props: ComponentProps<typeof SignalBadge>) => {
    const name = props.signalName ?? '';
    rowProbe.renders.set(name, (rowProbe.renders.get(name) ?? 0) + 1);
    return <Profiler id={name} onRender={id => rowProbe.commits.set(id, (rowProbe.commits.get(id) ?? 0) + 1)}>
      <ActualSignalBadge {...props} />
    </Profiler>;
  });
  vi.mocked(getLoopProbeSnapshot).mockReturnValue(probeSnapshot);
  vi.mocked(subscribeLoopProbe).mockImplementation(() => () => {});
  vi.mocked(observeLoopProbe).mockImplementation(() => () => {});
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
    status: 404, headers: { 'Content-Type': 'application/json' },
  })));
});
afterEach(() => {
  cleanup();
  for (const release of releases.splice(0).reverse()) release();
  closeConnectWindows(null);
  exitRecordingHmi();
  __resetConnectDownloadsForTest();
  setViewLockPolicy({})();
  vi.restoreAllMocks();
  gateway.snapshot = null;
  gateway.configNotice = { pending: false };
  _resetConnectStore();
  clearLicenseStatus();
  clearConnectWriteDrops();
  __resetHistorianStore();
  _resetWriteGateStore();
  resetConnectFileStatus();
  localStorage.clear();
  vi.unstubAllGlobals();
});


function mountPanel(overrides: Partial<RVViewer> = {}, { live = false, theme = rvDarkTheme } = {}) {
  // Integration cases use real viewport queries and live stores; existing cases
  // retain their explicit media-query fixture and viewer overrides.
  if (live) restoreViewport();
  const signalStore = new SignalStore();
  if (live) for (let i = 0; i < 65; i++) signalStore.register(`Signal_${i}`, `Root/Signal_${i}`, false, 'PLCInputBool');
  const leftPanelManager = overrides.leftPanelManager ?? new LeftPanelManager();
  leftPanelManager.open('connect', 420);
  const viewer = {
    leftPanelManager, signalStore: live ? signalStore : null, registry: null, signalBindingManager: undefined,
    loadTrust: { trusted: true }, lastLoadResult: live ? {} : null, getPlugin: () => undefined,
    ...overrides,
  } as unknown as RVViewer;
  releases.push(registerDockedWindow(leftPanelManager, 'connect', { title: 'CONNECT', open: () => { leftPanelManager.open('connect', 420); } }));
  if (live) releases.push(registerConnectSubWindows(leftPanelManager, { preloadHost: async () => {} }));
  const panel = () => <ThemeProvider theme={theme}><RVViewerProvider value={viewer}>
    <ConnectPanel />
  </RVViewerProvider></ThemeProvider>;
  const view = render(panel());
  const run = (action: 'open' | 'close') => withDeadline(commandRegistry.execute(`ui.panel.${action}`,
    { panelId: 'connect-bridges' }, { origin: 'ui', viewer }), `${action} Bridges`);
  return { ...view, viewer, signalStore, run, refresh: () => view.rerender(panel()) };
}

it('opens status details on click, never on hover', async () => {
  gateway.snapshot = { ...getConnectSnapshot(), state: 'connected', serverUrl: 'http://localhost:5100' };
  mountPanel();
  const trigger = screen.getByRole('button', { name: 'CONNECT information' });
  fireEvent.mouseOver(trigger);
  expect(screen.queryByText('Configuration: CONNECT gateway only')).toBeNull();
  fireEvent.click(trigger);
  expect(await screen.findByText('Configuration: CONNECT gateway only')).toBeTruthy();
  expect(screen.getByText('http://localhost:5100')).toBeTruthy();
});

// R2 #1: the old panel has no information trigger, so this regression is red there.
// The real configuration owner must survive closing that popover with a pending decision.
it('keeps configuration decisions and save failures alive after information closes', async () => {
  gateway.snapshot = { ...getConnectSnapshot(), state: 'connected' };
  setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json', conflict: {
    conflict: true, document: 'd1', ref: 'models/line.connect.json', fileRevision: 'r0',
    gatewayRevision: 'inst-a:10', diffSummary: 'different: interface-1', actions: ['load', 'keep'],
  } });
  const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'disabled', reason: 'Save failed for this project' } as never);
  mountPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve...' }));
  const owner = screen.getByTestId('connect-file-section');
  fireEvent.click(screen.getByRole('button', { name: 'CONNECT information' }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByText('Configuration: models/line.connect.json')).toBeNull());
  expect(screen.getByTestId('connect-file-section')).toBe(owner);
  fireEvent.click(screen.getByTestId('connect-file-load'));
  await waitFor(() => expect(screen.getByTestId('connect-file-error').textContent).toBe('Save failed for this project'));
  execute.mockRestore();
});

for (const short of [false, true]) it(`keeps gateway errors visible without information, short=${short}`, () => {
  const restore = forceCompactViewport(false, short);
  try {
    gateway.snapshot = { ...getConnectSnapshot(), state: 'error', errorMessage: 'Gateway request refused', errorKind: 'refused-origin' };
    mountPanel();
    expect(screen.getByText('Gateway request refused')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy origin' })).toBeTruthy();
    expect(screen.queryByText('Configuration: CONNECT gateway only')).toBeNull();
  } finally { restore(); }
});

function connectedInterfaces({ live = false } = {}) {
  const base = getConnectSnapshot();
  const snapshot: ReturnType<typeof getConnectSnapshot> = { ...base, state: 'connected',
    ...(live ? { serverUrl: 'http://compact-fix.test:5100', lastStatusUpdate: Date.now(),
      interfaceStatus: { 'interface-a': { status: 'Connected' }, 'interface-b': { status: 'Connected' } },
    } : {}),
    interfaces: ['interface-a', 'interface-b'].map(id => ({
      id, type: 'S7', enabled: live,
      ...(live ? { ipAddress: '192.168.1.10', rack: 0, slot: 1,
        s7: { connectionTimeoutMs: 1000, symbolTable: '' } } : {}),
      signals: Array.from({ length: 65 }, (_, i) => ({
        name: `Signal_${i}`, protocolAddress: `DB1.DBX${i}.0`, type: 'PLCInputBool', record: false,
      })),
    })),
  };
  if (live) {
    gateway.snapshot = null;
    connectStore.set(snapshot);
    _setBridgesLocal({ supported: true, loaded: true, mirrors: [], mappings: [] });
  } else gateway.snapshot = snapshot;
  localStorage.setItem('rv-connect-expanded-iface', 'interface-a');
  localStorage.setItem('rv-connect-compact', live ? 'auto' : 'on');
}

it.each([null, 'interface-a', 'interface-b'])('centers AddActionButton after the last interface and its signals (expanded=%s)', expanded => {
  connectedInterfaces();
  if (expanded) localStorage.setItem('rv-connect-expanded-iface', expanded);
  else localStorage.removeItem('rv-connect-expanded-iface');
  mountPanel();
  const add = screen.getByRole('button', { name: 'Add interface' });
  expect(add.hasAttribute('data-rv-add-action')).toBe(true);
  expect(add).toBe(screen.getByTestId('connect-add-interface'));
  const row = add.closest<HTMLElement>('.rv-add-action-row')!;
  const scroll = row.parentElement!;
  expect(scroll.classList.contains('rv-scroll')).toBe(true);
  expect(scroll.lastElementChild).toBe(row);
  expect(scroll.children).toHaveLength(3);
  for (const id of ['interface-a', 'interface-b']) {
    expect(scroll.contains(screen.getByRole('button', { name: `Interface '${id}'` }))).toBe(true);
  }
  const header = screen.getByText('Interfaces (2)').parentElement!;
  expect(header.textContent).toBe('Interfaces (2)');
  expect(within(header).queryByRole('button')).toBeNull();
  expect(!!screen.queryByRole('region', { name: 'Signal list' })).toBe(expanded !== null);
  expect(add.classList.contains('MuiButton-outlined')).toBe(true);
  const addBounds = add.getBoundingClientRect();
  const scrollBounds = scroll.getBoundingClientRect();
  expect(addBounds.width).toBeGreaterThan(0);
  expect(addBounds.left + addBounds.width / 2).toBeCloseTo(scrollBounds.left + scrollBounds.width / 2, 0);
});

it('keeps the bottom Add interface action disabled while configuration writes are refused', () => {
  connectedInterfaces();
  configureDocumentLease(true);
  releases.push(resetConnectDocumentLease);
  setConnectWebDocument({ projectId: 'other', documentId: 'other-model' });
  mountPanel();
  const add = screen.getByRole('button', { name: 'Add interface' }) as HTMLButtonElement;
  expect(connectMutationRefusal()).toBeTruthy();
  expect(add.disabled).toBe(true);
  const row = add.closest<HTMLElement>('.rv-add-action-row')!;
  expect(add.hasAttribute('data-rv-add-action')).toBe(true);
  expect(add.classList.contains('MuiButton-contained')).toBe(true);
  expect(row.parentElement!.lastElementChild).toBe(row);
  fireEvent.click(add);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('expands the only interface on mount and respects an explicit collapse after gateway updates', async () => {
  connectedInterfaces({ live: true });
  localStorage.removeItem('rv-connect-expanded-iface');
  const iface = getConnectSnapshot().interfaces[0];
  connectStore.set({ interfaces: [iface] });
  const view = mountPanel({}, { live: true });
  const identity = screen.getByRole('button', { name: `Interface '${iface.id}'` });
  expect(identity.getAttribute('aria-expanded')).toBe('true');
  await findSignalRowLabel('Signal_0');
  expect(screen.queryByRole('button', { name: '65 signals ▸' })).toBeNull();
  fireEvent.click(identity);
  expect(identity.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByTestId('connect-signals-toolbar')).toBeNull();
  // A fresh interfaces array must not undo the user's choice.
  act(() => connectStore.set({ interfaces: [{ ...iface }] }));
  view.refresh();
  expect(identity.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByTestId('connect-signals-toolbar')).toBeNull();
  expect(screen.getByRole('button', { name: '65 signals ▸' })).toBeTruthy();
});

it('expands the only interface when its configuration arrives after mount', async () => {
  connectedInterfaces({ live: true });
  localStorage.removeItem('rv-connect-expanded-iface');
  const iface = getConnectSnapshot().interfaces[0];
  connectStore.set({ interfaces: [] });
  mountPanel({}, { live: true });
  expect(screen.queryByTestId('connect-signals-toolbar')).toBeNull();
  act(() => connectStore.set({ interfaces: [iface] }));
  await findSignalRowLabel('Signal_0');
  expect(screen.getByRole('button', { name: `Interface '${iface.id}'` }).getAttribute('aria-expanded')).toBe('true');
});

it.each([null, 'interface-a', 'interface-b'])('preserves the saved expansion for two interfaces (saved=%s)', async saved => {
  connectedInterfaces({ live: true });
  if (saved) localStorage.setItem('rv-connect-expanded-iface', saved);
  else localStorage.removeItem('rv-connect-expanded-iface');
  const view = mountPanel({}, { live: true });
  for (const id of ['interface-a', 'interface-b']) {
    expect(screen.getByRole('button', { name: `Interface '${id}'` }).getAttribute('aria-expanded')).toBe(String(saved === id));
  }
  expect(!!screen.queryByTestId('connect-signals-toolbar')).toBe(saved !== null);
  if (saved) await findSignalRowLabel('Signal_0');
  const target = saved === 'interface-b' ? 'interface-a' : 'interface-b';
  fireEvent.click(screen.getByRole('button', { name: `Interface '${target}'` }));
  await findSignalRowLabel('Signal_0');
  expect(localStorage.getItem('rv-connect-expanded-iface')).toBe(target);
  view.unmount();
  mountPanel({}, { live: true });
  for (const id of ['interface-a', 'interface-b']) {
    expect(screen.getByRole('button', { name: `Interface '${id}'` }).getAttribute('aria-expanded')).toBe(String(target === id));
  }
  await findSignalRowLabel('Signal_0');
});

it('opens the signal list from the collapsed signal-count button and removes the hint', async () => {
  connectedInterfaces({ live: true });
  const iface = getConnectSnapshot().interfaces[0];
  // Include topic signals in the count, as well as legacy interface signals.
  connectStore.set({ interfaces: [{ ...iface, signals: iface.signals!.slice(-1), type: 'MQTT', topics: [{
    topic: 'plant', mode: 'Json', signals: iface.signals!.slice(0, -1),
  }] }] });
  mountPanel({}, { live: true });
  const identity = screen.getByRole('button', { name: `Interface '${iface.id}'` });
  expect(identity.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(identity);
  const hint = screen.getByRole('button', { name: '65 signals ▸' });
  expect(identity.contains(hint)).toBe(false);
  expect(getComputedStyle(hint).fontSize).toBe(`${FS_PX.label}px`);
  const color = document.createElement('span');
  color.style.color = INK_MID;
  expect(getComputedStyle(hint).color).toBe(color.style.color);
  expect(screen.queryByTestId('connect-signals-toolbar')).toBeNull();
  await withDeadline(page.getByRole('button', { name: '65 signals ▸', exact: true }).click(), 'Expand using the signal count');
  await findSignalRowLabel('Signal_0');
  expect(identity.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('connect-signals-toolbar')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '65 signals ▸' })).toBeNull();
});

for (const compact of ['on', 'off'] as const) for (const expanded of [false, true]) {
  it(`keeps arrow, name and status on one line at 320 px with Compact ${compact}, expanded=${expanded}`, async () => {
    connectedInterfaces({ live: true });
    localStorage.setItem('rv-connect-compact', compact);
    localStorage.setItem(LS_KEY_CONNECT_PANEL_WIDTH, '320');
    const snapshot = getConnectSnapshot();
    const iface: ConnectInterface = { ...snapshot.interfaces[0], id: 'sparkplug-production-line-with-a-long-interface-name',
      type: 'MQTT', preset: 'SparkplugB', brokerUrl: 'mqtt://compact-fix.test:1883' };
    connectStore.set({ interfaces: [iface], interfaceStatus: { [iface.id]: { status: 'Connected' } } });
    mountPanel({}, { live: true });
    const identity = screen.getByRole('button', { name: `Interface '${iface.id}'` });
    expect(identity.getAttribute('aria-expanded')).toBe('true');
    if (!expanded) fireEvent.click(identity);
    const name = within(identity).getByTitle(iface.id);
    const arrow = within(identity).getByTestId(expanded ? 'ExpandLessIcon' : 'ExpandMoreIcon');
    const status = within(identity).getByTestId('connect-interface-status');
    const panel = identity.closest('[data-left-panel]') as HTMLElement;
    await waitFor(() => {
      expect(panel.clientWidth).toBeCloseTo(320, 0);
      expect(identity.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(status.textContent).toBe('Connected');
      expect(getComputedStyle(identity).flexWrap).toBe('nowrap');
      expect(getComputedStyle(identity.parentElement!).flexWrap).toBe('nowrap');
      expect(getComputedStyle(identity).cursor).toBe('pointer');
      expect(getComputedStyle(arrow).fontSize).toBe(`${ICON_SIZE.sm}px`);
      expect(getComputedStyle(arrow).flexShrink).toBe('0');
      expect(getComputedStyle(status).flexShrink).toBe('0');
      expect(getComputedStyle(name).textOverflow).toBe('ellipsis');
      expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
      const bounds = [arrow, ...identity.querySelectorAll('span[title]'), status].map(element => element.getBoundingClientRect());
      for (const box of bounds) {
        expect(box.width).toBeGreaterThan(0);
        expect(box.height).toBeGreaterThan(0);
        expect(box.left).toBeGreaterThanOrEqual(panel.getBoundingClientRect().left);
        expect(box.right).toBeLessThanOrEqual(panel.getBoundingClientRect().right);
      }
      expect(Math.max(...bounds.map(box => box.top)) - Math.min(...bounds.map(box => box.top))).toBeLessThanOrEqual(2);
      expect(arrow.getBoundingClientRect().right).toBeLessThanOrEqual(name.getBoundingClientRect().left);
      const power = screen.getByTestId('connect-interface-power').getBoundingClientRect();
      expect(power.right).toBeLessThanOrEqual(arrow.getBoundingClientRect().left);
      expect(Math.abs(power.top + power.height / 2 - status.getBoundingClientRect().top - status.getBoundingClientRect().height / 2)).toBeLessThanOrEqual(2);
    }, { timeout: ASYNC_TIMEOUT_MS });
    const hoverColor = document.createElement('span');
    hoverColor.style.backgroundColor = ROW_HOVER;
    await withDeadline(page.getByRole('button', { name: `Interface '${iface.id}'`, exact: true }).hover(), 'Hover the interface name');
    await waitFor(() => expect(getComputedStyle(identity).backgroundColor).toBe(hoverColor.style.backgroundColor), { timeout: ASYNC_TIMEOUT_MS });
  });
}

it('puts compact search on its own full-width row and wraps the complete configuration notice', async () => {
  connectedInterfaces();
  const store = getProjectStore();
  const project = { ...store.getSnapshot(), project: { id: 'p1' }, writable: false,
    documents: [{ id: 'd1', path: 'models/line.glb', name: 'Line', tier: 'user' }],
  } as ProjectSnapshot;
  vi.spyOn(store, 'getSnapshot').mockReturnValue(project);
  vi.spyOn(store, 'getBackend').mockReturnValue({ writable: false } as ProjectBackend);
  configureDocumentLease(true);
  releases.push(resetConnectDocumentLease);
  setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'format', ok: true,
    leaseId: 'L', webDocument: { projectId: 'p1', documentId: 'd1' } }));
  await withDeadline(transitionConnectDocument({ projectId: 'p1', documentId: 'd1' }), 'Activate read-only configuration');
  mountPanel();
  const search = await screen.findByRole('textbox', { name: 'Search signals' }, { timeout: ASYNC_TIMEOUT_MS });
  const header = screen.getByTestId('connect-signals-header');
  const toolbar = screen.getByTestId('connect-signals-toolbar');
  const field = search.closest<HTMLElement>('.MuiTextField-root')!;
  expect(toolbar.contains(search)).toBe(false);
  expect(field.parentElement).toBe(header);
  expect(field.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom).toBeCloseTo(4, 0);
  expect(field.getBoundingClientRect().width).toBeCloseTo(header.getBoundingClientRect().width, 0);
  expect(getComputedStyle(field).minWidth).toBe('120px');
  expect(getComputedStyle(search).fontSize).toBe(`${FS_PX.label}px`);
  expect(getComputedStyle(search).paddingTop).toBe('4px');
  const notice = screen.getByTestId('connect-file-status');
  expect(notice.textContent).toBe('Not saved in project. This project is read-only.');
  expect(notice.classList.contains('MuiTypography-noWrap')).toBe(false);
  expect(getComputedStyle(notice).whiteSpace).toBe('normal');
  const configuration = screen.getByTestId('connect-file-section');
  expect(getComputedStyle(configuration).display).toBe('grid');
  expect(getComputedStyle(notice.parentElement!).gridColumn).toBe('1 / -1');
  expect(notice.getBoundingClientRect().width).toBeCloseTo(configuration.getBoundingClientRect().width, 0);
  expectVisible(notice);
});

for (const compact of ['on', 'off']) it(`shows one mapping summary for the expanded interface, compact=${compact}`, async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-compact', compact);
  const iface = { ...gateway.snapshot!.interfaces[0], signals: [] };
  const report = reconcileSignals(Array.from({ length: 53 }, (_, i) => ({
    name: `Missing_${i}`, localName: `Missing_${i}`, type: 'PLCOutputBool' as const,
  })), iface);
  gateway.snapshot = { ...gateway.snapshot!, interfaces: [iface], reconcileReports: { [iface.id]: report } };
  mountPanel();
  const mapping = await screen.findByRole('button', { name: 'Signal mapping' }, { timeout: ASYNC_TIMEOUT_MS });
  expect(screen.getAllByRole('button', { name: 'Signal mapping' })).toHaveLength(1);
  expect(screen.getAllByText('0/53 mapped')).toHaveLength(1);
  expect(screen.getByText('Signals (0)')).toBeTruthy();
  expect(mapping.title).toBe('53 need attention');
  expect(within(mapping).getByRole('img', { name: '53 need attention' })).toBeTruthy();
  const color = document.createElement('span');
  color.style.color = ISA_AMBER;
  expect(getComputedStyle(mapping).color).toBe(color.style.color);
  expect(getComputedStyle(within(mapping).getByText('0/53 mapped')).fontVariantNumeric).toBe('tabular-nums');
  const interfaceRow = screen.getByRole('button', { name: `Interface '${iface.id}'` }).parentElement!;
  expect(within(interfaceRow).queryByText(/need attention|Mapping:/)).toBeNull();
  expect(within(interfaceRow).queryByText(/^\d+$/)).toBeNull();
});

it('renders Bridges (0) in the footer with the same casing and style as Log', async () => {
  connectedInterfaces();
  const host = bridgesHost();
  mountPanel({ leftPanelManager: host.leftPanelManager });
  const bridges = await screen.findByRole('button', { name: 'Bridges (0)' }, { timeout: ASYNC_TIMEOUT_MS });
  const log = screen.getByRole('button', { name: 'Log' });
  expect(bridges.textContent).toBe('Bridges (0)');
  expect(bridges.getAttribute('aria-pressed')).toBe('false');
  for (const button of [bridges, log]) {
    expect(getComputedStyle(button).textTransform).toBe('none');
    expect(getComputedStyle(button).fontSize).toBe(`${FS_PX.label}px`);
    expect(getComputedStyle(button).paddingTop).toBe('4px');
  }
  expect(getComputedStyle(bridges).color).toBe(getComputedStyle(log).color);
});

it('persists focus, keeps Close, ignores editable Escape, and consumes focus Escape before selection', async () => {
  connectedInterfaces();
  const first = mountPanel();
  const focus = await screen.findByRole('button', { name: 'Focus signals' });
  fireEvent.click(focus);
  expect(focus.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Log' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Add interface' }).hasAttribute('data-rv-add-action')).toBe(true);
  const search = screen.getByRole('textbox', { name: 'Search signals' });
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(focus.getAttribute('aria-pressed')).toBe('true');
  first.unmount();
  mountPanel();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
  const selectionClear = vi.fn();
  window.addEventListener('keydown', selectionClear);
  try {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => { document.body.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(selectionClear).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false');
  } finally { window.removeEventListener('keydown', selectionClear); }
});

it('suspends saved focus when no interface is expanded', () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  localStorage.removeItem('rv-connect-expanded-iface');
  mountPanel();
  expect(screen.getByText('Interfaces (2)')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Log' })).toBeTruthy();
  expect(localStorage.getItem('rv-connect-focus')).toBe('true');
});

it('opens mapping by click and keeps its Check action available', async () => {
  connectedInterfaces();
  mountPanel();
  const chip = await screen.findByRole('button', { name: 'Signal mapping' });
  expect(screen.queryByRole('button', { name: 'Check' })).toBeNull();
  fireEvent.click(chip);
  expect(screen.getByRole('button', { name: 'Check' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Addresses' })).toBeTruthy();
});

for (const width of [1600, 800]) for (const height of [900, 768]) {
  it(`allocates the list in the full two-interface panel at ${width}x${height}`, async () => {
    await withDeadline(page.viewport(width, height), `Set viewport to ${width}x${height}`);
    connectedInterfaces();
    const restore = forceCompactViewport(width < 900, height < 800);
    try {
      mountPanel();
      await screen.findByRole('button', { name: 'Focus signals' });
      const content = screen.getByTestId('connect-panel-content');
      const lists = content.querySelectorAll('.rv-scroll');
      const list = lists[lists.length - 1] as HTMLElement;
      // plan-2691: 0.65 statt 0.70, das umrandete Add nach R-ADD braucht ~22 px mehr (Orchestrator-Entscheidung A, 08.12.2026); mit einer dense-Variante (2701 P2) wieder 0.70
      expect(list.getBoundingClientRect().height / content.getBoundingClientRect().height).toBeGreaterThanOrEqual(height === 768 ? 0.65 : 0.7);
      const add = screen.getByRole('button', { name: 'Add interface' });
      expect(add.hasAttribute('data-rv-add-action')).toBe(true);
      expect(add.closest('.rv-add-action-row')).toBeTruthy();
    } finally { restore(); }
  });
}

it('opens address import after the mapping popover has exited and returns focus to the chip', async () => {
  connectedInterfaces();
  mountPanel();
  const chip = await screen.findByRole('button', { name: 'Signal mapping' });
  fireEvent.click(chip);
  fireEvent.click(screen.getByRole('button', { name: 'Addresses' }));
  fireEvent.click(screen.getByTestId('connect-import-address-table'));
  expect(await screen.findByTestId('address-table-import-dialog')).toBeTruthy();
  expect(screen.queryByTestId('connect-automap')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(document.activeElement).toBe(chip));
});


// Deliberately suppress the exit callback while retaining the real MUI transition.
function MappingTransitionWithoutExit(props: ComponentProps<typeof Grow>) {
  return <Grow {...props} onExited={undefined} />;
}

it('opens mapping import once when onExited never arrives and releases the popover', async () => {
  connectedInterfaces();
  const theme = createTheme(rvDarkTheme, {
    transitions: { duration: { leavingScreen: 0 } },
    components: { MuiPopover: { defaultProps: {
      slots: { transition: MappingTransitionWithoutExit },
    } } },
  });
  mountPanel({}, { theme });
  const chip = await screen.findByRole('button', { name: 'Signal mapping' });
  fireEvent.click(chip);
  fireEvent.click(screen.getByRole('button', { name: 'Addresses' }));
  fireEvent.click(screen.getByTestId('connect-import-address-table'));
  await waitFor(() => {
    expect(screen.getAllByTestId('address-table-import-dialog')).toHaveLength(1);
    expect(document.querySelector('.MuiPopover-root')).toBeNull();
  }, { timeout: ASYNC_TIMEOUT_MS });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(document.activeElement).toBe(chip), { timeout: ASYNC_TIMEOUT_MS });
  // Give any duplicate continuation time to fire; it must not reopen the dialog.
  await withDeadline(act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); }), 'Settle mapping continuation');
  expect(screen.queryByTestId('address-table-import-dialog')).toBeNull();
});

async function pressEscape(target: EventTarget = document.body) {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

async function closeInformation() {
  await pressEscape(document.activeElement ?? document.body);
  await waitFor(() => expect(screen.queryByText(/^Configuration:/)).toBeNull());
}

async function prepareProjectSave() {
  connectedInterfaces();
  const store = getProjectStore();
  const project = { ...store.getSnapshot(), project: { id: 'p1' }, writable: true,
    documents: [{ id: 'd1', path: 'models/line.glb', name: 'Line', tier: 'user' }],
  } as ProjectSnapshot;
  const backend = { writable: true } as ProjectBackend;
  vi.spyOn(store, 'getSnapshot').mockReturnValue(project);
  vi.spyOn(store, 'getBackend').mockReturnValue(backend);
  configureDocumentLease(true);
  setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'save', ok: true,
    leaseId: 'L', webDocument: { projectId: 'p1', documentId: 'd1' } }));
  await withDeadline(transitionConnectDocument({ projectId: 'p1', documentId: 'd1' }), 'Activate project configuration');
  const execute = vi.spyOn(commandRegistry, 'execute')
    .mockResolvedValueOnce({ ok: true, value: { decision: 'destination-required', readOnly: false,
      suggestedFile: 'models/line.connect.json', model: 'Line' } } as never)
    .mockResolvedValueOnce({ ok: false, kind: 'disabled', reason: 'Project disk is full' } as never);
  return execute;
}

// R2 #1: a real writable document, the real creation hook and its decision loop.
it('keeps Save in project, its decision and save errors mounted across information close', async () => {
  const execute = await prepareProjectSave();
  mountPanel();
  const save = await screen.findByRole('button', { name: 'Save in project...' });
  const owner = screen.getByTestId('connect-file-section');
  const information = screen.getByRole('button', { name: 'CONNECT information' });
  information.focus();
  fireEvent.click(information);
  await screen.findByText('Configuration: CONNECT gateway only');
  await closeInformation();
  await waitFor(() => expect(document.activeElement).toBe(information));
  expect(screen.getByRole('button', { name: 'Save in project...' })).toBe(save);
  expect(screen.getByTestId('connect-file-section')).toBe(owner);
  save.focus();
  await act(async () => { fireEvent.click(save); });
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText("Save this model's CONNECT configuration in the project?")).toBeTruthy();
  expect(screen.getByTestId('connect-file-section')).toBe(owner);
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Save in project' })); });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(await screen.findByText('Project disk is full')).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(save));
  expect(execute).toHaveBeenNthCalledWith(1, CONNECT_INTERFACE_CREATE_COMMAND,
    { document: 'd1', destination: 'project' }, expect.objectContaining({ origin: 'ui' }));
  expect(execute).toHaveBeenNthCalledWith(2, CONNECT_INTERFACE_CREATE_COMMAND,
    { document: 'd1', destination: 'project' }, expect.objectContaining({ origin: 'ui' }));
  information.focus();
  fireEvent.click(information);
  await screen.findByText('Configuration: CONNECT gateway only');
  await closeInformation();
  expect(screen.getByTestId('connect-file-section')).toBe(owner);
  expect(screen.getByRole('button', { name: 'Save in project...' })).toBe(save);
  expect(screen.getByText('Project disk is full').getBoundingClientRect().height).toBeGreaterThan(0);
});

it('keeps an open Save in project dialog alive when the information popover unmounts', async () => {
  const execute = await prepareProjectSave();
  mountPanel();
  fireEvent.click(screen.getByRole('button', { name: 'CONNECT information' }));
  const information = await screen.findByText('Configuration: CONNECT gateway only');
  const popover = information.closest('.MuiPopover-root');
  // Dispatch directly: MUI hides the panel from accessibility queries while the
  // popover is open. An owner incorrectly moved inside the popover also reaches
  // the dialog here, so its unmount (rather than a missing trigger) breaks this test.
  const save = await screen.findByRole('button', { name: 'Save in project...', hidden: true });
  const owner = screen.getByTestId('connect-file-section');
  await act(async () => { fireEvent.click(save); });
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText("Save this model's CONNECT configuration in the project?")).toBeTruthy();
  const backdrop = popover?.querySelector<HTMLElement>('.MuiBackdrop-root');
  expect(backdrop).toBeTruthy();
  fireEvent.click(backdrop!);
  await waitFor(() => expect(information.isConnected).toBe(false));
  expect(popover?.isConnected).toBe(false);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expectVisible(dialog);
  expect(screen.getByTestId('connect-file-section')).toBe(owner);
  expect(execute).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  expect(execute).toHaveBeenCalledTimes(1);
});

for (const kind of ['fill', 'import'] as const) for (const confirm of [false, true]) {
  it(`${kind} survives the mapping transition, ${confirm ? 'confirms' : 'cancels'} and restores chip focus`, async () => {
    connectedInterfaces();
    const iface = gateway.snapshot!.interfaces[0];
    connectStore.set({ availableTypes: [{ type: 'S7', label: 'S7', description: '', defaults: {}, signals: {
      supportsDiscovery: true, supportsManualAdd: true, addressValidatable: false, directionFromAddress: false,
      addressLabel: 'Address', addressHint: '', addressExamples: [], dataTypes: [],
    } }] });
    installFakeGateway({ interfaces: gateway.snapshot!.interfaces, revision: 1 });
    await fetchInterfaces();
    const fillPlan = planFillAddresses({ iface: { ...iface, signals: [] },
      model: [{ name: 'Enable', localName: 'Enable', type: 'PLCOutputBool' }],
      discovered: [{ symbolKey: 'Enable', displayName: 'Enable', protocolAddress: '%Q1.0',
        dataType: 'BOOL', direction: 'output', browsePath: 'Enable', contract: 'current' }],
    });
    fillPlan.base = getConnectConfigPlanBase();
    vi.mocked(planFillAddressesFromController).mockResolvedValue(fillPlan);
    vi.mocked(applyFillAddresses).mockResolvedValue({ outcome: 'committed', instance: 'test-gateway', revision: 1, results: [], warnings: [] });
    const importPlan = { base: getConnectConfigPlanBase(), interfaceId: iface.id, existing: 'fillEmpty' as const,
      rows: [{ line: 1, name: 'Enable', address: '%Q1.0', type: 'PLCOutputBool', status: 'create' as const }],
      counts: { create: 1, update: 0, unchanged: 0, kept: 0, rejected: 0 },
    };
    vi.mocked(planAddressTableImportFor).mockResolvedValue(importPlan);
    vi.mocked(applyAddressTableImport).mockResolvedValue({ outcome: 'committed', instance: 'test-gateway', revision: 1, results: [], warnings: [] });
    mountPanel();
    const chip = await screen.findByRole('button', { name: 'Signal mapping' });
    chip.focus();
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole('button', { name: 'Addresses' }));
    fireEvent.click(screen.getByTestId(kind === 'fill' ? 'connect-fill-addresses' : 'connect-import-address-table'));
    const dialog = await screen.findByTestId(kind === 'fill' ? 'fill-addresses-dialog' : 'address-table-import-dialog');
    // onExited has run: the popover body is gone, while the independent dialog stays.
    expect(screen.queryByTestId('connect-automap')).toBeNull();
    await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
    expect(dialog.isConnected).toBe(true);
    if (kind === 'import') fireEvent.change(screen.getByTestId('address-table-text'), { target: { value: 'Enable;%Q1.0\n' } });
    const apply = within(dialog).getByTestId(kind === 'fill' ? 'fill-addresses-apply' : 'address-table-apply') as HTMLButtonElement;
    await waitFor(() => expect(apply.disabled).toBe(false));
    expect(addressSources.applyFill).not.toHaveBeenCalled();
    expect(addressSources.applyImport).not.toHaveBeenCalled();
    if (confirm) {
      await act(async () => { fireEvent.click(apply); });
      expect(kind === 'fill' ? addressSources.applyFill : addressSources.applyImport)
        .toHaveBeenCalledWith(kind === 'fill' ? fillPlan : importPlan);
      expect(await within(dialog).findByText(/written in one batch/)).toBeTruthy();
      // The action row precedes the title-bar X in RvDialog.
      fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]);
    } else {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(addressSources.applyFill).not.toHaveBeenCalled();
      expect(addressSources.applyImport).not.toHaveBeenCalled();
    }
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(chip));
  });
}

function license(patch: Partial<LicenseStatus> = {}): LicenseStatus {
  return { state: 'LicensedCommunity', gatewayAllowed: true, maxSignals: 20, admittedSignals: 2,
    effectiveNow: '2026-12-07T10:00:00Z', overLimitSignals: [], registration: null, ...patch };
}

function expectVisible(node: HTMLElement): void {
  expect(node.getBoundingClientRect().height).toBeGreaterThan(0);
  for (let ancestor: HTMLElement | null = node; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    expect(style.display).not.toBe('none');
    expect(style.visibility).not.toBe('hidden');
  }
}

const warningCases: Array<{ name: string; apply(viewer: RVViewer): void; assert(): void }> = [
  { name: 'another interface write failures', apply: () => {
    gateway.snapshot = { ...gateway.snapshot!, interfaceStatus: { 'interface-b': { status: 'Connected', writeHealth: {
      resyncCount: 0, failedWrites: 2, refusedWrites: 1, requeued: 0, droppedOverflow: 0, held: false,
    } } } };
  }, assert: () => {
    expectVisible(screen.getByRole('button', { name: "Interface 'interface-b'" }));
    expectVisible(screen.getByText('Writes: resyncs 0 failed 2 refused 1'));
    expectVisible(screen.getByRole('button', { name: 'Resync inputs' }));
  } },
  { name: 'another interface mapping problem', apply: () => {
    const iface = gateway.snapshot!.interfaces[1];
    const report = reconcileSignals([{ name: 'Missing', localName: 'Missing', type: 'PLCOutputBool' }], iface);
    gateway.snapshot = { ...gateway.snapshot!, reconcileReports: { [iface.id]: report } };
  }, assert: () => {
    expectVisible(screen.getByRole('button', { name: "Interface 'interface-b'" }));
    expectVisible(screen.getByRole('button', { name: '1 need attention' }));
  } },
  { name: 'another interface Writes blocked', apply: () => markWriteGateReadOnly(gateway.snapshot!.serverUrl, 'interface-b'),
    assert: () => {
      expectVisible(screen.getByRole('button', { name: "Interface 'interface-b'" }));
      expectVisible(screen.getByTestId('writes-blocked-badge'));
    } },
  { name: 'another interface signal issue', apply: () => {
    gateway.snapshot = { ...gateway.snapshot!, interfaceStatus: { 'interface-b': { status: 'Connected', signalIssues: [
      { signal: 'Signal_0', kind: 'OutOfBounds', message: 'Address outside payload' },
    ] } } };
  }, assert: () => {
    expectVisible(screen.getByRole('button', { name: "Interface 'interface-b'" }));
    expectVisible(screen.getByRole('button', { name: '1 signal is configured but never receives values' }));
  } },
  { name: 'gateway error and Copy origin', apply: () => {
    gateway.snapshot = { ...gateway.snapshot!, errorMessage: 'Gateway request refused', errorKind: 'refused-origin' };
  }, assert: () => {
    expectVisible(screen.getByText('Gateway request refused'));
    expectVisible(screen.getByRole('button', { name: 'Copy origin' }));
  } },
  { name: 'historian and Fix', apply: () => {
    vi.spyOn(historianStore, 'getSnapshot').mockReturnValue({ ...historianStore.getSnapshot(), status: {
      enabled: true, connected: false, bucket: null, lastWriteUtc: null, droppedPoints: 0, authError: true, disabledReason: null,
    } });
  }, assert: () => {
    expectVisible(screen.getByText('Historian not recording - auth error, check token'));
    expectVisible(screen.getByRole('button', { name: 'Fix...' }));
  } },
  { name: 'license attention', apply: () => _setLicenseSnapshotForTests({ status: license({ state: 'Degraded', error: 'expired' }) }),
    assert: () => expectVisible(screen.getByRole('button', { name: /License degraded/ })) },
  { name: 'unreachable gateway', apply: () => { gateway.snapshot = { ...gateway.snapshot!, gatewayUnreachable: true }; },
    assert: () => expectVisible(screen.getByText(/The CONNECT gateway stopped responding/)) },
  { name: 'save failure', apply: () => setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json', state: 'not-saved', reason: 'Disk full' }),
    assert: () => expectVisible(screen.getByText('Not saved: Disk full')) },
  { name: 'previous save failure', apply: () => setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json', previousSaveError: 'Previous file could not be saved' }),
    assert: () => expectVisible(screen.getByText('Previous file could not be saved')) },
  { name: 'configuration conflict and Resolve', apply: () => setConnectFileStatus({ conflict: {
    conflict: true, document: 'd1', ref: 'models/line.connect.json', fileRevision: 'r0', gatewayRevision: 'inst-a:10',
    diffSummary: 'different: interface-a', actions: ['load', 'keep'],
  } }), assert: () => {
    expectVisible(screen.getByText("Gateway configuration differs from the model's file."));
    expectVisible(screen.getByRole('button', { name: 'Resolve...' }));
  } },
  { name: 'refused configuration writes', apply: () => setConnectFileStatus({ pushMode: true, refused: [{ interfaceId: 'interface-b', reason: 'Not supported' }] }),
    assert: () => expectVisible(screen.getByText('interface-b: Not supported')) },
  { name: 'risk refusal and Reload', apply: () => noteConnectRiskRefusal('risk_reload_required', 'Reload this tab before writing again'),
    assert: () => {
      expectVisible(screen.getByText('Reload this tab before writing again'));
      expectVisible(screen.getByRole('button', { name: 'Reload' }));
    } },
  { name: 'write reconciliation warning', apply: () => {
    gateway.snapshot = { ...gateway.snapshot!, interfaceStatus: { 'interface-b': { status: 'Connected', writeHealth: {
      resyncCount: 0, failedWrites: 0, requeued: 0, droppedOverflow: 0, held: false, holdOutcome: 'timeout',
    } } } };
  }, assert: () => {
    expectVisible(screen.getByText('Write reconciliation timed out; CONNECT released the held values.'));
    expectVisible(screen.getByRole('button', { name: 'Resync inputs' }));
  } },
  { name: 'write seat and Take over', apply: () => updateConnectWriteSeat({ type: 'write_seat', mine: false, max: 1, used: 1, holder: 'other-session' }),
    assert: () => {
      expectVisible(screen.getByText('Write seat in use by other-session.'));
      expectVisible(screen.getByRole('button', { name: 'Take over write seat' }));
    } },
  { name: 'dropped writes', apply: () => reportConnectWriteDrop(3, 'gate'),
    assert: () => expectVisible(screen.getByText(/CONNECT dropped 3 write/)) },
  { name: 'configuration changed and Reload', apply: () => { gateway.configNotice = { pending: true }; },
    assert: () => {
      expectVisible(screen.getByText('Configuration changed elsewhere'));
      expectVisible(screen.getByRole('button', { name: 'Reload' }));
    } },
  { name: 'blocked value stream', apply: viewer => { Object.assign(viewer, { lastLoadResult: null }); },
    assert: () => expectVisible(screen.getByText(/No model loaded \u2014 signal values are not streamed/)) },
  { name: 'registration card', apply: () => _setLicenseSnapshotForTests({ status: license({ state: 'Unlicensed', gatewayAllowed: false }) }),
    assert: () => {
      expectVisible(screen.getByTestId('register-connect-card'));
      expectVisible(screen.getByRole('textbox', { name: 'Email' }));
    } },
];

for (const mode of ['normal', 'compact', 'focus'] as const) for (const late of [false, true]) for (const warning of warningCases) {
  it(`D7 ${warning.name} stays visible in ${mode}, ${late ? 'arriving after mount' : 'present at mount'}`, async () => {
    const restore = forceCompactViewport(false, mode !== 'normal');
    releases.push(restore);
    connectedInterfaces();
    localStorage.setItem('rv-connect-compact', mode === 'normal' ? 'off' : 'on');
    localStorage.setItem('rv-connect-focus', String(mode === 'focus'));
    const overrides = { lastLoadResult: {} as NonNullable<RVViewer['lastLoadResult']> };
    if (!late) warning.apply(overrides as RVViewer);
    const view = mountPanel(overrides);
    if (late) {
      if (mode === 'focus') expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
      await act(async () => { warning.apply(view.viewer); });
      view.refresh();
    }
    await waitFor(warning.assert);
    expect(screen.queryByText(/^Configuration:/)).toBeNull();
  });
}

it('suspends saved focus for the entire edit dialog and restores it after Cancel', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  // Expose actions through a real problem row on the non-focused interface.
  gateway.snapshot = { ...gateway.snapshot!, interfaceStatus: { 'interface-b': { status: 'Error', error: 'Worker failed' } } };
  mountPanel();
  fireEvent.click(screen.getByRole('button', { name: "Actions for interface 'interface-b'" }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit\u2026' }));
  const dialog = await screen.findByRole('dialog');
  expect(screen.getByRole('button', { name: 'Focus signals', hidden: true }).getAttribute('aria-pressed')).toBe('false');
  expect(localStorage.getItem('rv-connect-focus')).toBe('true');
  // An unrelated panel render must not lift the lock while the dialog remains open.
  act(() => reportConnectWriteDrop(1, 'socket'));
  expect(dialog.isConnected).toBe(true);
  expect(screen.getByRole('button', { name: 'Focus signals', hidden: true }).getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true'));
  expect(localStorage.getItem('rv-connect-focus')).toBe('true');
});

it('suspends focus until registration has completed and the success card has gone', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  _setLicenseSnapshotForTests({ status: license({ state: 'Unlicensed', gatewayAllowed: false }) });
  mountPanel();
  await screen.findByTestId('register-connect-card');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false'));
  act(() => _setLicenseSnapshotForTests({ status: license() }));
  expect(await screen.findByText('CONNECT is registered.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false');
  await waitFor(() => expect(screen.queryByTestId('register-connect-card')).toBeNull(), { timeout: 4000 });
  // Card removal is followed by the panel's MutationObserver and a React render.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true'));
  expect(localStorage.getItem('rv-connect-focus')).toBe('true');
});

it('suspends focus in the actual Signals variant and restores its preference on leaving it', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  const unlock = setViewLockPolicy({ readOnlyConnect: true });
  mountPanel();
  expect(screen.getByText('Signals', { exact: true })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Focus signals' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'CONNECT information' })).toBeNull();
  expect(screen.getAllByText('Signal_0: \u2014')).toHaveLength(2);
  expect(localStorage.getItem('rv-connect-focus')).toBe('true');
  act(unlock);
  expect((await screen.findByRole('button', { name: 'Focus signals' })).getAttribute('aria-pressed')).toBe('true');
});

it('isolated scene consumes Escape before focus, then focus preserves selection', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  const clearIsolation = vi.fn();
  let isolated = true;
  // Same boot registration order and document/capture phase as rv-viewer-boot.
  const isolation = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || isEscapeClaimed(event) || isEditableEvent(event) || !isolated
      || !keyEventBelongsToViewer(event, undefined, true)) return;
    isolated = false;
    clearIsolation();
    event.preventDefault();
    event.stopPropagation();
  };
  document.addEventListener('keydown', isolation, true);
  releases.push(() => document.removeEventListener('keydown', isolation, true));
  mountPanel();
  const clearSelection = vi.fn((event: KeyboardEvent) => { if (!event.defaultPrevented && !isEscapeClaimed(event)) selected.length = 0; });
  const selected = ['part-a'];
  window.addEventListener('keydown', clearSelection);
  releases.push(() => window.removeEventListener('keydown', clearSelection));
  expect((await pressEscape()).defaultPrevented).toBe(true);
  expect(clearIsolation).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
  expect(selected).toEqual(['part-a']);
  expect((await pressEscape()).defaultPrevented).toBe(true);
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false');
  expect(clearIsolation).toHaveBeenCalledTimes(1);
  expect(selected).toEqual(['part-a']);
});

it('an information popover consumes Escape before focus', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  mountPanel();
  fireEvent.click(screen.getByRole('button', { name: 'CONNECT information' }));
  await screen.findByText('Configuration: CONNECT gateway only');
  await closeInformation();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
  await pressEscape();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false');
});

it('an address dialog consumes Escape before focus', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  mountPanel();
  fireEvent.click(screen.getByRole('button', { name: 'Signal mapping' }));
  fireEvent.click(screen.getByRole('button', { name: 'Addresses' }));
  fireEvent.click(screen.getByTestId('connect-import-address-table'));
  const dialog = await screen.findByTestId('address-table-import-dialog');
  expect(screen.queryByTestId('connect-automap')).toBeNull();
  await pressEscape(dialog.querySelector('input, textarea') ?? dialog);
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
  await pressEscape();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false');
});

it('keeps newly problematic hidden interfaces as actionable rows in focus', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  const view = mountPanel();
  expect(screen.queryByRole('button', { name: "Interface 'interface-b'" })).toBeNull();
  gateway.snapshot = { ...gateway.snapshot!, interfaceStatus: { 'interface-b': { status: 'Connected', writeHealth: {
    resyncCount: 0, failedWrites: 2, refusedWrites: 1, requeued: 0, droppedOverflow: 0, held: false,
  } } } };
  view.refresh();
  expect(screen.getByRole('button', { name: "Interface 'interface-b'" })).toBeTruthy();
  expect(screen.getByText('Writes: resyncs 0 failed 2 refused 1')).toBeTruthy();
  const resync = screen.getByRole('button', { name: 'Resync inputs' });
  const identity = screen.getByRole('button', { name: "Interface 'interface-b'" });
  const row = identity.getBoundingClientRect();
  const action = resync.getBoundingClientRect();
  expect(Math.abs((row.top + row.height / 2) - (action.top + action.height / 2))).toBeLessThanOrEqual(2);
  expect(screen.getByRole('button', { name: "Actions for interface 'interface-b'" })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
});

function bridgesHost() {
  const leftPanelManager = new LeftPanelManager();
  const preloadHost = vi.fn(async () => {});
  releases.push(registerConnectSubWindows(leftPanelManager, { preloadHost }));
  const viewer = { leftPanelManager, getPlugin: () => undefined } as unknown as RVViewer;
  const run = (action: 'open' | 'close' | 'toggle') => withDeadline(commandRegistry.execute(`ui.panel.${action}`,
    { panelId: 'connect-bridges' }, { origin: 'ui', viewer }), `${action} Bridges`);
  _setBridgesLocal({ supported: true, loaded: true, mirrors: [], mappings: [] });
  return { leftPanelManager, preloadHost, run };
}

it('opens Bridges by command before first panel mount and toggles the rendered window', async () => {
  connectedInterfaces();
  const host = bridgesHost();
  expect(screen.queryByTestId('connect-panel-content')).toBeNull();
  expect(await host.run('open')).toMatchObject({ ok: true });
  expect(host.leftPanelManager.isOpen('connect')).toBe(true);
  expect(getConnectBridgesOpen()).toBe(true);
  await withDeadline(whenPanelHostReady('connect-bridges', ASYNC_TIMEOUT_MS), 'Load the Bridges host');
  expect(host.preloadHost).toHaveBeenCalledTimes(1);
  mountPanel({ leftPanelManager: host.leftPanelManager });
  expect(await screen.findByText('Bridges', { exact: true })).toBeTruthy();
  await act(async () => { expect(await host.run('toggle')).toMatchObject({ ok: true }); });
  await waitFor(() => expect(screen.queryByText('Bridges', { exact: true })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Bridges (0)' }));
  expect(await screen.findByText('Bridges', { exact: true })).toBeTruthy();
});

it('opens Bridges for repeated reveals of the same row', async () => {
  connectedInterfaces();
  const host = bridgesHost();
  const view = mountPanel({ leftPanelManager: host.leftPanelManager });
  for (let attempt = 0; attempt < 2; attempt++) {
    act(() => requestConnectBridgeReveal('mapping:0'));
    expect(await screen.findByText('Bridges', { exact: true })).toBeTruthy();
    await waitFor(() => expect(getConnectBridges().revealKey).toBeNull());
    await act(async () => { await host.run('close'); });
    await waitFor(() => expect(screen.queryByText('Bridges', { exact: true })).toBeNull());
    view.refresh();
  }
});

it('a Bridges floating window consumes Escape before focus', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  const host = bridgesHost();
  mountPanel({ leftPanelManager: host.leftPanelManager });
  await act(async () => { await host.run('open'); });
  await screen.findByText('Bridges', { exact: true });
  await pressEscape();
  await waitFor(() => expect(screen.queryByText('Bridges', { exact: true })).toBeNull());
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
  await pressEscape();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('false');
});

it('plugin deactivation closes Bridges and releases its opener', async () => {
  connectedInterfaces();
  const leftPanelManager = new LeftPanelManager();
  const viewer = { leftPanelManager, modelProvenance: { trusted: false }, getPlugin: () => undefined } as unknown as RVViewer;
  // onActivate registers the real plugin-owned windows; no discovery/timers from init are needed.
  const plugin = new ConnectPlugin();
  plugin.onActivate(viewer);
  releases.push(() => plugin.dispose());
  _setBridgesLocal({ supported: true, loaded: true, mirrors: [], mappings: [] });
  await withDeadline(commandRegistry.execute('ui.panel.open', { panelId: 'connect-bridges' }, { origin: 'ui', viewer }), 'Open plugin Bridges');
  mountPanel({ leftPanelManager });
  await screen.findByText('Bridges', { exact: true });
  act(() => plugin.onDeactivate());
  expect(panelOpeners.has('connect-bridges')).toBe(false);
  expect(getConnectBridgesOpen()).toBe(false);
  expect(leftPanelManager.isOpen('connect')).toBe(false);
  await waitFor(() => expect(screen.queryByText('Bridges', { exact: true })).toBeNull());
});

it('the Signals variant refuses the registered Bridges command and renders no bridge controls', async () => {
  connectedInterfaces();
  const host = bridgesHost();
  releases.push(setViewLockPolicy({ readOnlyConnect: true }));
  expect(await host.run('open')).toMatchObject({ ok: false, reason: 'Bridges are unavailable in the read-only Signals panel' });
  expect(getConnectBridgesOpen()).toBe(false);
  expect(panelOpeners.get('connect-bridges')!.isOpen!()).toBe(false);
  mountPanel({ leftPanelManager: host.leftPanelManager });
  expect(screen.getByText('Signals', { exact: true })).toBeTruthy();
  expect(screen.queryByText('Bridges', { exact: true })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Bridges (0)' })).toBeNull();
});

it('a refused Bridges command cannot open it through its footer trigger', async () => {
  connectedInterfaces();
  const host = bridgesHost();
  mountPanel({ leftPanelManager: host.leftPanelManager });
  const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'disabled', reason: 'Window denied' } as never);
  fireEvent.click(screen.getByRole('button', { name: 'Bridges (0)' }));
  await waitFor(() => expect(execute).toHaveBeenCalledWith('ui.panel.toggle', { panelId: 'connect-bridges' }, expect.objectContaining({ origin: 'ui' })));
  expect(getConnectBridgesOpen()).toBe(false);
  expect(screen.queryByText('Bridges', { exact: true })).toBeNull();
});


it('Close in focus dispatches ui.panel.close and closes the docked panel', async () => {
  connectedInterfaces();
  localStorage.setItem('rv-connect-focus', 'true');
  const view = mountPanel();
  const execute = vi.spyOn(commandRegistry, 'execute');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(view.viewer.leftPanelManager.isOpen('connect')).toBe(false));
  expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'connect' }, expect.objectContaining({ origin: 'ui' }));
});


it('the Bridges registry follows a switch to Signals and back', async () => {
  connectedInterfaces();
  const host = bridgesHost();
  mountPanel({ leftPanelManager: host.leftPanelManager });
  await act(async () => { await host.run('open'); });
  await screen.findByText('Bridges', { exact: true });
  let unlock = () => {};
  act(() => { unlock = setViewLockPolicy({ readOnlyConnect: true }); });
  releases.push(unlock);
  expect(panelOpeners.get('connect-bridges')!.isOpen!()).toBe(false);
  expect(screen.queryByText('Bridges', { exact: true })).toBeNull();
  act(unlock);
  expect(panelOpeners.get('connect-bridges')!.isOpen!()).toBe(true);
  expect(await screen.findByText('Bridges', { exact: true })).toBeTruthy();
});

for (const status of ['Error', 'Unreachable', 'SignalLimitExceeded']) for (const late of [false, true]) {
  it(`shows worker ${status} without error text on B while A has focus, late=${late}`, async () => {
    connectedInterfaces({ live: true });
    localStorage.setItem('rv-connect-focus', 'true');
    const publish = () => connectStore.set({ interfaceStatus: {
      'interface-a': { status: 'Connected' }, 'interface-b': { status },
    } });
    if (!late) publish();
    mountPanel({}, { live: true });
    if (late) {
      expect(screen.queryByRole('button', { name: "Interface 'interface-b'" })).toBeNull();
      act(publish);
    }
    const identity = await screen.findByRole('button', { name: "Interface 'interface-b'" }, { timeout: ASYNC_TIMEOUT_MS });
    expect(identity.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(identity.textContent).toMatch(status === 'SignalLimitExceeded' ? /signal limit/i : new RegExp(status, 'i'));
    expect(screen.getByRole('button', { name: "Actions for interface 'interface-b'" })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
    act(() => connectStore.set({ interfaceStatus: { 'interface-a': { status: 'Connected' }, 'interface-b': { status: 'Connected' } } }));
    expect(screen.queryByRole('button', { name: "Interface 'interface-b'" })).toBeNull();
  });
}

it('identifies the focused interface in the toolbar with two interfaces and saved focus', async () => {
  connectedInterfaces({ live: true });
  localStorage.setItem('rv-connect-focus', 'true');
  const first = mountPanel({}, { live: true });
  expect(screen.getByText('interface-a · Signals (65)').getBoundingClientRect().height).toBeGreaterThan(0);
  expect(screen.queryByRole('button', { name: "Interface 'interface-a'" })).toBeNull();
  first.unmount();
  mountPanel({}, { live: true });
  expect(screen.getByText('interface-a · Signals (65)')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Focus signals' }).getAttribute('aria-pressed')).toBe('true');
});

function mountStatusLine(compact?: 'on' | 'off') {
  connectedInterfaces({ live: true });
  if (compact) localStorage.setItem('rv-connect-compact', compact);
  connectStore.set({ serverVersion: '6.3.9', activeProfile: 'Production', updateSupported: true });
  patchConnectPerformance({ supported: true, level: 'High' });
  __setConnectDownloadsForTest({ loaded: true, beta: null, stable: {
    url: 'https://web.realvirtual.io/download/realvirtual-Connect.exe', version: '6.3.10', build: 40, buildDate: '2026-08-01',
  } });
  return mountPanel({}, { live: true });
}

it.each(['off', 'on'] as const)('keeps CONNECT visible at 14 px/600 above performance data with Compact %s', async compact => {
  mountStatusLine(compact);
  const performance = await screen.findByRole('button', { name: 'Performance: High' }, { timeout: ASYNC_TIMEOUT_MS });
  const title = screen.getByText('CONNECT', { exact: true });
  const style = getComputedStyle(title);
  expect(style.fontSize).toBe('14px');
  expect(style.fontWeight).toBe('600');
  expect(style.fontFamily).toContain('Inter');
  expect(style.flexShrink).toBe('0');
  expect(title.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(title.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(getComputedStyle(title.closest('[data-window-title]')!).flexShrink).toBe('0');
  const statusLine = performance.closest('[data-window-status-line]') as HTMLElement;
  expect(statusLine).toBeTruthy();
  expect(statusLine.getBoundingClientRect().top).toBeGreaterThanOrEqual(title.getBoundingClientRect().bottom);
  expect(title.closest('[data-window-title]')!.contains(performance)).toBe(false);
  expect(within(statusLine).getByRole('button', { name: /Response time.*ms/ })).toBeTruthy();
  expect(within(statusLine).getByRole('button', { name: /^Update available/ })).toBeTruthy();
});

it('omits the operational status row when the gateway is disconnected', () => {
  mountStatusLine();
  act(() => connectStore.set({ state: 'disconnected' }));
  const header = screen.getByText('CONNECT', { exact: true }).closest('[data-window-header]')!;
  expect(header.querySelector('[data-window-status-line]')).toBeNull();
});

for (const compact of ['on', 'off'] as const) for (const grouping of ['topic', 'tree'] as const) {
  it(`aligns CONNECT sections and ${grouping} groups on the 12 px edge with Compact ${compact}`, async () => {
    connectedInterfaces({ live: true });
    localStorage.setItem('rv-connect-compact', compact);
    setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json' });
    const snapshot = getConnectSnapshot();
    const signals = snapshot.interfaces[0].signals!;
    const endpoint = 'mqtt://alignment.test:1883';
    connectStore.set({ interfaces: [{ ...snapshot.interfaces[0], type: 'MQTT', brokerUrl: endpoint,
      signals: grouping === 'tree' ? signals.map(sig => ({ ...sig, protocolAddress: `plant/line/${sig.name}` })) : [],
      topics: grouping === 'topic' ? [{ topic: 'plant', mode: 'Json', signals }] : [],
    }, snapshot.interfaces[1]] });
    mountPanel({}, { live: true });
    const configuration = await screen.findByText('Configuration', { exact: true }, { timeout: ASYNC_TIMEOUT_MS });
    const groupLabel = await screen.findByTitle('plant', {}, { timeout: ASYNC_TIMEOUT_MS });
    const performance = await screen.findByRole('button', { name: /^Performance:/ }, { timeout: ASYNC_TIMEOUT_MS });
    const group = groupLabel.parentElement!;
    const title = screen.getByText('CONNECT', { exact: true });
    const bridges = screen.getByRole('button', { name: 'Bridges (0)' });
    const toolbar = screen.getByTestId('connect-signals-toolbar');
    const targets = [title, performance, configuration, screen.getByTitle('models/line.connect.json'), screen.getByText('Interfaces (2)'),
      screen.getAllByTestId('connect-interface-power')[0], screen.getByTitle(endpoint),
      within(toolbar).getByText('Signals (65)'), group, group.firstElementChild!,
      within(bridges).getByText('Bridges (0)'), screen.getByTestId('connect-file-status')];
    const panel = title.closest('[data-left-panel]')!;
    await waitFor(() => {
      const edge = title.getBoundingClientRect().left;
      expect(Math.abs(edge - panel.getBoundingClientRect().left - 12)).toBeLessThanOrEqual(1);
      for (const target of targets) {
        const bounds = target.getBoundingClientRect();
        expect(bounds.width).toBeGreaterThan(0);
        expect(bounds.height).toBeGreaterThan(0);
        expect(Math.abs(bounds.left - edge)).toBeLessThanOrEqual(1);
      }
      const search = screen.queryByRole('textbox', { name: 'Search signals' });
      expect(!!search).toBe(compact === 'on');
      if (search) expect(Math.abs(search.closest('.MuiTextField-root')!.getBoundingClientRect().left - edge)).toBeLessThanOrEqual(1);
    }, { timeout: ASYNC_TIMEOUT_MS });
    if (grouping === 'tree') {
      const childLabel = await screen.findByTitle('plant/line', {}, { timeout: ASYNC_TIMEOUT_MS });
      const child = childLabel.parentElement!;
      expect(child.getAttribute('data-rv-depth')).toBe('1');
      expect(child.firstElementChild!.getBoundingClientRect().left - group.firstElementChild!.getBoundingClientRect().left).toBeCloseTo(8, 0);
    }
  });
}

it.each(['on', 'off'] as const)('shows no status-dot icon in the header or before Performance with Compact %s', async compact => {
  mountStatusLine(compact);
  const performance = await screen.findByRole('button', { name: 'Performance: High' }, { timeout: ASYNC_TIMEOUT_MS });
  const header = performance.closest('[data-window-header]')!;
  const statusLine = performance.closest('[data-window-status-line]')!;
  expect(header.querySelector('[data-testid="FiberManualRecordIcon"], [data-testid="CircleIcon"]')).toBeNull();
  expect(statusLine.querySelector('svg')).toBeNull();
  expect(statusLine.firstElementChild).toBe(screen.getByTestId('connect-performance-summary'));
  expect(screen.getByTestId('connect-performance-summary').firstElementChild).toBe(performance);
});

for (const entry of [
  { name: 'Performance in the status line opens performance settings directly and focus returns on close',
    action: /^Performance:/, section: 'performance' },
  { name: 'update notice opens connection settings directly',
    action: /^Update available/, section: 'connection' },
] as const) {
  it(entry.name, async () => {
    mountStatusLine();
    const trigger = await screen.findByRole('button', { name: entry.action }, { timeout: ASYNC_TIMEOUT_MS });
    expect(trigger.closest('[data-window-header]')).toBeTruthy();
    expect(document.querySelector('.MuiPopover-root')).toBeNull();
    trigger.focus();
    await withDeadline(page.getByRole('button', { name: entry.action }).click(), `Open ${entry.section} settings`);
    await waitFor(() => {
      const state = getConnectOptionsWindow();
      expect({ open: state.open, section: state.section }).toEqual({ open: true, section: entry.section });
      // Do not subset-match a DOM node: its enumerable React fibre points back
      // into the entire mounted tree. Compare the focus-return target by identity.
      expect(state.trigger === trigger).toBe(true);
    }, { timeout: ASYNC_TIMEOUT_MS });
    expect(screen.queryByText(/^Configuration:/)).toBeNull();
    expect(document.querySelector('.MuiPopover-root')).toBeNull();
    const title = await screen.findByText('CONNECT Settings', { exact: true }, { timeout: ASYNC_TIMEOUT_MS });
    const window = title.closest('[data-ui-panel]') as HTMLElement;
    const input = within(window).getByRole('textbox', { name: 'Server' });
    input.focus();
    expect(document.activeElement).toBe(input);
    fireEvent.click(within(window).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(getConnectOptionsWindow().open).toBe(false), { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() => expect(document.activeElement).toBe(trigger), { timeout: ASYNC_TIMEOUT_MS });
    expect(trigger.isConnected).toBe(true);
  });
}

it('the information popover contains no actions', async () => {
  mountStatusLine();
  const performance = await screen.findByRole('button', { name: /^Performance:/ }, { timeout: ASYNC_TIMEOUT_MS });
  expect(performance.closest('[data-window-header]')).toBeTruthy();
  const responseTime = await screen.findByRole('button', { name: /Response time.*ms/ }, { timeout: ASYNC_TIMEOUT_MS });
  expect(responseTime.closest('[data-window-header]')).toBeTruthy();
  const trigger = screen.getByRole('button', { name: 'CONNECT information' });
  trigger.focus();
  await withDeadline(page.getByRole('button', { name: 'CONNECT information', exact: true }).click(), 'Open CONNECT information');
  const information = await screen.findByText('Configuration: CONNECT gateway only', {}, { timeout: ASYNC_TIMEOUT_MS });
  const popover = information.closest('.MuiPopover-paper') as HTMLElement;
  expect(popover).toBeTruthy();
  expect(within(popover).getByText('http://compact-fix.test:5100')).toBeTruthy();
  expect(within(popover).getByText('Profile: Production')).toBeTruthy();
  expect(within(popover).getByText('Version: 6.3.9')).toBeTruthy();
  expect(within(popover).queryByRole('button', { name: /Response time.*ms/, hidden: true })).toBeNull();
  expect(within(popover).queryByRole('button', { hidden: true })).toBeNull();
  expect(within(popover).queryByRole('link', { hidden: true })).toBeNull();
  expect(getConnectOptionsWindow().open).toBe(false);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(document.querySelector('.MuiPopover-root')).toBeNull(), { timeout: ASYNC_TIMEOUT_MS });
  await waitFor(() => expect(document.activeElement).toBe(trigger), { timeout: ASYNC_TIMEOUT_MS });
});

const unavailableCases = [
  { name: 'gateway disconnected', disable: () => connectStore.set({ state: 'disconnected' }),
    restore: () => connectStore.set({ state: 'connected' }), reason: 'Connect to a CONNECT gateway to open Bridges' },
  { name: 'gateway without Bridges', disable: () => _setBridgesLocal({ supported: false }),
    restore: () => _setBridgesLocal({ supported: true }), reason: 'Bridges are unavailable on this CONNECT gateway' },
  { name: 'document permission lost', disable: () => {
    configureDocumentLease(true);
    setConnectWebDocument({ projectId: 'another-project', documentId: 'another-document' });
  }, restore: resetConnectDocumentLease, reason: 'Bridges are unavailable without an active CONNECT configuration for this model' },
];
for (const condition of unavailableCases) {
  it(`refuses Bridges for ${condition.name} before mounting its host`, async () => {
    connectedInterfaces({ live: true });
    condition.disable();
    const leftPanelManager = new LeftPanelManager();
    releases.push(registerConnectSubWindows(leftPanelManager, { preloadHost: async () => {} }));
    const viewer = { leftPanelManager, getPlugin: () => undefined } as unknown as RVViewer;
    expect(await withDeadline(commandRegistry.execute('ui.panel.open', { panelId: 'connect-bridges' }, { origin: 'ui', viewer }), 'Refuse Bridges'))
      .toMatchObject({ ok: false, reason: condition.reason });
    expect(leftPanelManager.isOpen('connect')).toBe(false);
    expect(getConnectBridgesOpen()).toBe(false);
    expect(panelOpeners.get('connect-bridges')!.isOpen!()).toBe(false);
  });
  it(`keeps Bridges registry and rendering in sync when ${condition.name} changes`, async () => {
    connectedInterfaces({ live: true });
    const view = mountPanel({}, { live: true });
    const opener = panelOpeners.get('connect-bridges')!;
    const changed = vi.fn();
    releases.push(opener.subscribe!(changed));
    await withDeadline(act(async () => { expect(await withDeadline(view.run('open'), 'Open Bridges')).toMatchObject({ ok: true }); }), 'Commit the open Bridges window');
    await screen.findByText('Bridges', { exact: true }, { timeout: ASYNC_TIMEOUT_MS });
    changed.mockClear();
    act(condition.disable);
    await waitFor(() => expect(screen.queryByText('Bridges', { exact: true })).toBeNull(), { timeout: ASYNC_TIMEOUT_MS });
    expect(opener.isOpen!()).toBe(false);
    expect(changed).toHaveBeenCalled();
    await withDeadline(act(async () => { expect(await withDeadline(view.run('open'), 'Refuse reopening Bridges')).toMatchObject({ ok: false, reason: condition.reason }); }), 'Commit the refused Bridges command');
    act(condition.restore);
    expect(opener.isOpen!()).toBe(true);
    await screen.findByText('Bridges', { exact: true }, { timeout: ASYNC_TIMEOUT_MS });
  });
}

function signalList() {
  const panel = screen.getByTestId('connect-panel-content').closest('[data-left-panel]') as HTMLElement;
  const search = screen.queryByRole('textbox', { name: 'Search signals' });
  const lists = panel.querySelectorAll<HTMLElement>('.rv-scroll');
  return { panel, search, list: lists[lists.length - 1] };
}

for (const width of [360, 380, 420]) for (const compact of ['on', 'off'] as const) {
  it(`keeps every Sparkplug signal name at least 40% wide and its value visible at ${width} px with Compact ${compact}`, async () => {
    connectedInterfaces({ live: true });
    localStorage.setItem('rv-connect-compact', compact);
    localStorage.setItem(LS_KEY_CONNECT_PANEL_WIDTH, String(width));
    const previousVariant = getSignalDisplaySettings().chipVariant;
    releases.push(() => setChipVariant(previousVariant));
    setChipVariant('full');
    const signals = ['Temperature', 'Pressure', 'MotorSpeed', 'DiagnosticCounter'].map((metric, i) => ({
      name: `Line1_Edge_Diagnostics_${metric}`,
      protocolAddress: `Line1/Edge/Diagnostics/${metric}`,
      type: 'PLCOutputFloat', record: false, value: 20.9 + i,
    }));
    const signalStore = new SignalStore();
    for (const sig of signals) signalStore.register(sig.name, `Root/${sig.name}`, sig.value, sig.type);
    const snapshot = getConnectSnapshot();
    connectStore.set({ interfaces: [{ ...snapshot.interfaces[0], type: 'MQTT', preset: 'SparkplugB',
      brokerUrl: 'mqtt://compact-fix.test:1883', signals: [], topics: [{
        topic: 'spBv1.0/Line1/+/Edge/#', mode: 'SparkplugB',
        sparkplug: { groupId: 'Line1', edgeNodeId: 'Edge', allowRebirth: false, rebirthMinIntervalSec: 30 },
        signals: signals.map(({ value: _value, ...sig }) => sig),
      }],
    }] });
    mountPanel({ signalStore }, { live: true });
    for (const sig of signals) await findSignalRowLabel(sig.name);
    await waitFor(() => {
      const { panel } = signalList();
      const panelBounds = panel.getBoundingClientRect();
      // The configured width excludes the panel's 1 px border.
      expect(panel.clientWidth).toBeCloseTo(width, 0);
      for (const sig of signals) {
        const label = getSignalRowLabel(sig.name);
        const row = label.parentElement!.parentElement!;
        const rowBounds = row.getBoundingClientRect();
        const labelBounds = label.getBoundingClientRect();
        expect(label.textContent?.trim()).toBe(sig.name);
        expect(labelBounds.width).toBeGreaterThanOrEqual(rowBounds.width * 0.4);
        expect(labelBounds.height).toBeGreaterThan(0);
        expect(getComputedStyle(label).textOverflow).toBe('ellipsis');
        const address = within(row).getByTitle(sig.protocolAddress);
        expect(address.textContent).toBe(sig.protocolAddress);
        expect(address.getBoundingClientRect().width).toBeGreaterThan(0);
        const chip = row.querySelector<HTMLElement>('.MuiChip-root')!;
        const chipBounds = chip.getBoundingClientRect();
        expect(chipBounds.width).toBeLessThanOrEqual(rowBounds.width * 0.5);
        expect(chipBounds.left).toBeGreaterThanOrEqual(labelBounds.right);
        expect(chipBounds.right).toBeLessThanOrEqual(panelBounds.right);
        const reading = within(chip).getByText(`OutFloat ${sig.value.toFixed(1)}`, { exact: true });
        const readingBounds = reading.getBoundingClientRect();
        const chipLabelBounds = chip.querySelector('.MuiChip-label')!.getBoundingClientRect();
        expect(readingBounds.width).toBeGreaterThan(0);
        expect(readingBounds.height).toBeGreaterThan(0);
        expect(readingBounds.left).toBeGreaterThanOrEqual(chipLabelBounds.left);
        expect(readingBounds.right).toBeLessThanOrEqual(chipLabelBounds.right + 1);
      }
    }, { timeout: ASYNC_TIMEOUT_MS });
  });
}

for (const width of [1600, 800]) for (const height of [900, 768]) {
  it(`uses automatic density and measures the entire two-interface panel at ${width}x${height}`, async () => {
    await withDeadline(page.viewport(width, height), `Set viewport to ${width}x${height}`);
    connectedInterfaces({ live: true });
    mountPanel({}, { live: true });
    await findSignalRowLabel('Signal_0');
    const { panel, search, list } = signalList();
    expect(localStorage.getItem('rv-connect-compact')).toBe('auto');
    expect(!!search).toBe(height < 800);
    expect(screen.getByRole('button', { name: 'CONNECT information' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Log' })).toBeTruthy();
    expect(screen.getByRole('button', { name: "Interface 'interface-b'" })).toBeTruthy();
    expect(panel.contains(list)).toBe(true);
    const panelHeight = panel.getBoundingClientRect().height;
    const listHeight = list.getBoundingClientRect().height;
    const ratio = listHeight / panelHeight;
    console.info('plan-2691 full-panel list height', { width, height, panelHeight, listHeight, ratio });
    expect(panelHeight).toBeGreaterThan(0);
    expect(listHeight).toBeGreaterThan(0);
    // plan-2691: 0.65 statt 0.70, das umrandete Add nach R-ADD braucht ~22 px mehr (Orchestrator-Entscheidung A, 08.12.2026); mit einer dense-Variante (2701 P2) wieder 0.70
    if (height === 768) expect(ratio).toBeGreaterThanOrEqual(0.65);
  });
}

it('switches auto density between 900 and 768 px while the panel stays mounted', async () => {
  connectedInterfaces({ live: true });
  mountPanel({}, { live: true });
  expect(screen.queryByRole('textbox', { name: 'Search signals' })).toBeNull();
  await withDeadline(page.viewport(1600, 768), 'Reduce the viewport height');
  await screen.findByRole('textbox', { name: 'Search signals' }, { timeout: ASYNC_TIMEOUT_MS });
  await withDeadline(page.viewport(1600, 900), 'Restore the viewport height');
  await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Search signals' })).toBeNull(), { timeout: ASYNC_TIMEOUT_MS });
  expect(localStorage.getItem('rv-connect-compact')).toBe('auto');
});

for (const override of ['auto', 'on', 'off'] as const) {
  it(`honors Compact ${override} in the recording shell at 768 px`, async () => {
    await withDeadline(page.viewport(1600, 768), 'Set the recording viewport');
    connectedInterfaces({ live: true });
    localStorage.setItem('rv-connect-compact', override);
    enterRecordingHmi({});
    mountPanel({}, { live: true });
    await findSignalRowLabel('Signal_0');
    expect(!!screen.queryByRole('textbox', { name: 'Search signals' })).toBe(override === 'on');
    expect(localStorage.getItem('rv-connect-compact')).toBe(override);
    if (override === 'auto') {
      act(() => exitRecordingHmi());
      await screen.findByRole('textbox', { name: 'Search signals' }, { timeout: ASYNC_TIMEOUT_MS });
    }
  });
}

it('counts zero additional signal-row renders and Profiler commits for unchanged panel data', async () => {
  connectedInterfaces({ live: true });
  localStorage.setItem('rv-connect-compact', 'on');
  const view = mountPanel({}, { live: true });
  await findSignalRowLabel('Signal_0');
  // Let virtualizer measurements and first subscription values settle.
  await withDeadline(act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); }), 'Settle signal-row measurements');
  const before = new Map(rowProbe.renders);
  const commits = new Map(rowProbe.commits);
  expect(before.size).toBeGreaterThan(0);
  expect(commits.size).toBeGreaterThan(0);
  for (let i = 0; i < 3; i++) await withDeadline(act(async () => { view.refresh(); }), 'Commit unchanged panel data');
  expect(rowProbe.renders).toEqual(before);
  expect(rowProbe.commits).toEqual(commits);
  // Positive control: this counts real work inside the row, rather than stable DOM nodes.
  act(() => view.signalStore.set('Signal_0', true));
  await waitFor(() => expect(rowProbe.renders.get('Signal_0')).toBeGreaterThan(before.get('Signal_0')!), { timeout: ASYNC_TIMEOUT_MS });
  expect(rowProbe.commits.get('Signal_0')).toBeGreaterThan(commits.get('Signal_0')!);
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { userEvent } from 'vitest/browser';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { BrowseWindow, sparkplugBrowseRows, discoverySignalStructure } from '../src/core/hmi/connect/BrowseWindow';
import { AddInterfaceDialog } from '../src/core/hmi/connect/AddInterfaceDialog';
import { InterfaceCard } from '../src/core/hmi/connect/InterfaceCard';
import { SignalListView } from '../src/core/hmi/connect/SignalListView';
import { interfaceTypeLabel } from '../src/core/hmi/connect-panel-shared';
import { interfacePreset, isSewUdpInterface, isSparkplugInterface } from '../src/core/hmi/connect-interface-kind';
import { CONNECT_INTERFACE_TYPES } from '../src/core/hmi/connect-profiles';
import { _resetConnectStore, _store, setServerUrl, setActiveInterface, mapDiscoveredSignal, setConnectInterfaceTypeDefaults, getConnectSnapshot } from '../src/core/hmi/connect-state';
import { fetchInterfaces } from '../src/core/hmi/connect-config-ops';
import { startDiscovery } from '../src/core/hmi/connect-signal-ops';
import { sparkplugAllowsRebirth } from '../src/core/hmi/connect-sparkplug';
import { clearLicenseStatus } from '../src/core/hmi/license-store';
import { _resetWindowStack, topEntry } from '../src/core/hmi/window-stack';
import type { ConnectInterface, SparkplugDiscoveryNode, WireDiscoveredSignal, WireDiscoveryResult } from '../src/core/hmi/connect-types';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';
import { getSignalRowLabel } from './helpers/signal-row-label';
import { useState } from 'react';

const creation = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../src/core/hmi/connect-interface-create-ui', () => ({ useConnectInterfaceCreate: () => ({ create: creation.create, dialog: null }) }));
const measurements = vi.hoisted(() => ({ measure: vi.fn(), tracked: new WeakSet<object>(), current: null as { measurementsCache: unknown[] } | null }));
vi.mock('@tanstack/react-virtual', async importOriginal => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>();
  return { ...actual, useVirtualizer: (...args: Parameters<typeof actual.useVirtualizer>) => {
    const virtualizer = actual.useVirtualizer(...args);
    measurements.current = virtualizer;
    if (!measurements.tracked.has(virtualizer)) {
      const measure = virtualizer.measure;
      virtualizer.measure = () => { measurements.measure(); measure(); };
      measurements.tracked.add(virtualizer);
    }
    return virtualizer;
  } };
});

const viewer = { signalStore: null, registry: null, signalBindingManager: undefined } as unknown as RVViewer;
const iface: ConnectInterface = { id: 'sparkplugb-1', type: 'MQTT', preset: 'SparkplugB', enabled: true, topics: [], signals: [] };
const wrap = (body: React.ReactNode) => <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>{body}</RVViewerProvider></ThemeProvider>;
const metric = (name = 'Folder/Speed'): WireDiscoveredSignal => ({
  name: name.replaceAll('/', '_'), displayName: name.replaceAll('/', '_'), symbolKey: name.replaceAll('/', '_'),
  protocolAddress: `DemoPlant/Line1-Edge/Device1/${name}`, browsePath: `DemoPlant/Line1-Edge/Device1/${name}`,
  dataType: 'Float', direction: 'output', currentValue: 12.5,
});
const node = (patch: Partial<SparkplugDiscoveryNode> = {}): SparkplugDiscoveryNode => ({
  group: 'DemoPlant', edge: 'Line1-Edge', device: null, online: true, birthThisSession: false,
  namesFromCache: false, metricsMissing: true, status: 'Metric list missing', metrics: [],
  rebirth: { group: 'DemoPlant', edge: 'Line1-Edge', slotWaitMs: 0 }, ...patch,
});
const snapshot = (metrics: WireDiscoveredSignal[] = []): WireDiscoveryResult => ({
  signals: metrics,
  sparkplug: { truncated: false, nodes: [node(), ...(metrics.length ? [node({ device: 'Device1', metrics, metricsMissing: false,
    namesFromCache: true, namesUpdatedAt: new Date().toISOString(), status: 'Names known, waiting for BIRTH' })] : [])] },
});
function show(result: WireDiscoveryResult = snapshot()) {
  setActiveInterface(iface.id);
  _store.set({ discoveredSignals: (result.signals ?? []).map(mapDiscoveredSignal), discoverySparkplug: result.sparkplug, discoveryNotes: result.notes });
  return render(wrap(<BrowseWindow open onClose={vi.fn()} />));
}
function route(handler: (path: string, init: RequestInit | undefined, url: URL) => Response | Promise<Response> | undefined) {
  const fetch = globalThis.fetch as unknown as Mock;
  const fallback = fetch.getMockImplementation()!;
  fetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    return handler(parsed.pathname, init, parsed) ?? fallback(input, init);
  });
}
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
let gateway: FakeGateway;
beforeEach(async () => {
  localStorage.clear(); _resetConnectStore(); _resetWindowStack(); clearLicenseStatus();
  creation.create.mockReset();
  measurements.measure.mockClear();
  setConnectInterfaceTypeDefaults(CONNECT_INTERFACE_TYPES);
  setServerUrl('http://gw.test:5100');
  vi.stubGlobal('__RV_RELEASED_GATES__', ['connect.mqttSparkplugB']);
  gateway = installFakeGateway({ interfaces: [{ ...iface }] });
  await fetchInterfaces();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetConnectStore(); _resetWindowStack(); clearLicenseStatus(); });

function groupedInterface(): ConnectInterface {
  return { ...iface, topics: [
    { topic: 'spBv1.0/DemoPlant/+/Line1-Edge/#', mode: 'SparkplugB',
      sparkplug: { groupId: 'DemoPlant', edgeNodeId: 'Line1-Edge', allowRebirth: false, rebirthMinIntervalSec: 30 },
      signals: [
        { name: 'Speed', protocolAddress: 'DemoPlant/Line1-Edge/Device1/Speed', type: 'PLCOutputFloat', record: false },
        { name: 'Temperature', protocolAddress: 'DemoPlant/Line1-Edge/Device1/Temperature', type: 'PLCOutputFloat', record: false },
      ] },
    { topic: 'spBv1.0/Utilities/+/+/#', mode: 'SparkplugB',
      sparkplug: { groupId: 'Utilities', edgeNodeId: '', allowRebirth: false, rebirthMinIntervalSec: 30 },
      signals: [{ name: 'Pressure', protocolAddress: 'Utilities/Edge/Device/Pressure', type: 'PLCOutputFloat', record: false }] },
  ] };
}
async function showSignalGroups(onBrowse = vi.fn()) {
  gateway.interfaces[0] = groupedInterface();
  await fetchInterfaces();
  render(wrap(<div style={{ height: 400, display: 'flex', flexDirection: 'column' }}>
    <SignalListView iface={getConnectSnapshot().interfaces[0]} overLimitSignals={[]} onBrowse={onBrowse} />
  </div>));
  await waitFor(() => expect(screen.getByRole('group', { name: 'DemoPlant / Line1-Edge' })).toBeTruthy(), { timeout: 2000 });
}
const signalRow = (name: string) => getSignalRowLabel(name).closest<HTMLElement>('[aria-selected]')!;
const openGroupMenu = () => fireEvent.click(within(screen.getByRole('group', { name: 'DemoPlant / Line1-Edge' }))
  .getByRole('button', { name: "Topic settings for 'spBv1.0/DemoPlant/+/Line1-Edge/#'" }));

function expectCenteredAdd(button: HTMLElement) {
  expect(button.hasAttribute('data-rv-add-action')).toBe(true);
  const row = button.closest<HTMLElement>('.rv-add-action-row')!;
  expect(row).toBeTruthy();
  const buttonBounds = button.getBoundingClientRect();
  const rowBounds = row.getBoundingClientRect();
  expect(buttonBounds.width).toBeGreaterThan(0);
  expect(buttonBounds.left + buttonBounds.width / 2).toBeCloseTo(rowBounds.left + rowBounds.width / 2, 0);
}

describe('Sparkplug signal list groups', () => {
  it('empty state: primary Browse, BIRTH guidance, centered primary AddActionButton', () => {
    const browse = vi.fn();
    render(wrap(<SignalListView iface={iface} overLimitSignals={[]} onBrowse={browse} />));
    const primary = screen.getByRole('button', { name: 'Browse signals…' });
    expect(primary.classList.contains('MuiButton-contained')).toBe(true);
    expect(screen.getByText('Lists every Sparkplug group on this broker from its BIRTH messages. A group is created when you add signals.')).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add Sparkplug B group…' });
    expect(add.classList.contains('MuiButton-contained')).toBe(true);
    expectCenteredAdd(add);
    expect(add.getBoundingClientRect().top).toBeGreaterThanOrEqual(primary.getBoundingClientRect().bottom);
    fireEvent.click(primary);
    expect(browse).toHaveBeenCalledTimes(1);
    expect(browse).toHaveBeenCalledWith(undefined);
    fireEvent.click(add);
    expect(screen.getByRole('dialog', { name: 'Add Sparkplug B group' })).toBeTruthy();
  });

  it('group header: identity, read-only, count, Browse scope through the group menu', async () => {
    const browse = vi.fn();
    await showSignalGroups(browse);
    const group = screen.getByRole('group', { name: 'DemoPlant / Line1-Edge' });
    expect(within(group).getByText('read-only')).toBeTruthy();
    expect(within(group).getByText('2 signals')).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'Utilities' })).getByText('1 signal')).toBeTruthy();
    openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse this group…' }));
    expect(browse).toHaveBeenCalledTimes(1);
    expect(browse).toHaveBeenCalledWith('DemoPlant');
  });

  it('group menu Browse: prefilled group filter', async () => {
    gateway.interfaces[0] = groupedInterface(); await fetchInterfaces();
    const result = snapshot([metric('Speed')]);
    route(path => path.endsWith('/sparkplug-cache') ? json(result) : undefined);
    function ListWithBrowse() {
      const [scope, setScope] = useState<string>();
      return <>
        <div style={{ height: 400, display: 'flex', flexDirection: 'column' }}>
          <SignalListView iface={getConnectSnapshot().interfaces[0]} overLimitSignals={[]} onBrowse={group => {
            setScope(group); setActiveInterface(iface.id);
            _store.set({ discoveredSignals: result.signals!.map(mapDiscoveredSignal), discoverySparkplug: result.sparkplug });
          }} />
        </div>
        {scope !== undefined && <BrowseWindow open initialGroupFilter={scope} onClose={vi.fn()} />}
      </>;
    }
    render(wrap(<ListWithBrowse />));
    await waitFor(() => expect(screen.getByRole('group', { name: 'DemoPlant / Line1-Edge' })).toBeTruthy(), { timeout: 2000 });
    openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse this group…' }));
    await waitFor(() => expect((screen.getByLabelText('Group filter') as HTMLInputElement).value).toBe('DemoPlant'), { timeout: 2000 });
  });

  it('Add group: centered outlined AddActionButton below populated groups, without a duplicate in the options menu', async () => {
    await showSignalGroups();
    const add = screen.getByRole('button', { name: 'Add Sparkplug B group…' });
    expectCenteredAdd(add);
    expect(add.classList.contains('MuiButton-outlined')).toBe(true);
    for (const group of screen.getAllByRole('group')) {
      expect(add.getBoundingClientRect().top).toBeGreaterThanOrEqual(group.getBoundingClientRect().bottom);
    }
    fireEvent.click(add);
    expect(screen.getByRole('dialog', { name: 'Add Sparkplug B group' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2000 });
    // R-ADD (plan-2701): one add at the end of the list; the options menu no longer repeats it.
    fireEvent.click(screen.getByRole('button', { name: `Signal options for '${iface.id}'` }));
    expect(screen.queryByRole('menuitem', { name: 'Add Sparkplug B group…' })).toBeNull();
  });

  it('shows no Browse button outside menus in a populated list and exactly one Browse signals button when empty', async () => {
    await showSignalGroups();
    expect(screen.queryAllByRole('button', { name: /^Browse/ })).toHaveLength(0);
    cleanup();
    render(wrap(<SignalListView iface={iface} overLimitSignals={[]} onBrowse={vi.fn()} />));
    expect(screen.getAllByRole('button', { name: /^Browse/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Browse signals…' }).classList.contains('MuiButton-contained')).toBe(true);
  });

  it.each(['interface', 'signals', 'group'] as const)('%s menu: keyboard Browse and focus return after Escape and activation', async source => {
    const browse = vi.fn();
    if (source === 'interface') {
      render(wrap(<InterfaceCard iface={iface} overLimitSignals={[]} expanded={false} onToggle={vi.fn()} onSetEnabled={vi.fn()}
        onBrowse={browse} onImport={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />));
    } else await showSignalGroups(browse);
    const trigger = screen.getByRole('button', { name: source === 'interface' ? `Actions for interface '${iface.id}'`
      : source === 'signals' ? `Signal options for '${iface.id}'` : "Topic settings for 'spBv1.0/DemoPlant/+/Line1-Edge/#'" });
    const browseLabel = source === 'group' ? 'Browse this group…' : 'Browse signals…';
    trigger.focus();
    for (const key of ['{Escape}', '{Enter}']) {
      await userEvent.keyboard('{Enter}');
      const menu = await screen.findByRole('menu');
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      await userEvent.keyboard('{Home}');
      if (source === 'interface') await userEvent.keyboard('{ArrowDown}');
      expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: browseLabel }));
      await userEvent.keyboard(key);
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      if (key === '{Escape}') expect(browse).not.toHaveBeenCalled();
    }
    expect(browse).toHaveBeenCalledOnce();
    if (source === 'group') expect(browse).toHaveBeenCalledWith('DemoPlant');
    else if (source === 'signals') expect(browse).toHaveBeenCalledWith(undefined);
    else expect(browse).toHaveBeenCalledWith();
  });

  it('group selection: bulk binding deletion', async () => {
    await showSignalGroups();
    openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select all signals in this group' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull(), { timeout: 2000 });
    expect(signalRow('Speed').getAttribute('aria-selected')).toBe('true');
    expect(signalRow('Temperature').getAttribute('aria-selected')).toBe('true');
    expect(signalRow('Pressure').getAttribute('aria-selected')).toBe('false');
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Signal selection' })).getByRole('button', { name: 'Delete…' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete 2 signals?' });
    expect(gateway.opsCalls()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2 signals' }));
    await waitFor(() => expect(gateway.opsCalls()).toHaveLength(1), { timeout: 2000 });
    expect(gateway.opsCalls()[0].ops).toEqual(['Speed', 'Temperature'].map(name => ({
      op: 'signal.remove', interfaceId: iface.id, topic: groupedInterface().topics![0].topic, name,
    })));
  });

  it('Remove group: confirmation and topics patch', async () => {
    await showSignalGroups();
    openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove group…' }));
    const dialog = screen.getByRole('dialog', { name: "Remove group 'DemoPlant / Line1-Edge'?" });
    expect(within(dialog).getByText("Remove group 'DemoPlant / Line1-Edge'? 2 bound signals are removed with it.")).toBeTruthy();
    expect(gateway.opsCalls()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove group' }));
    await waitFor(() => expect(gateway.opsCalls()).toHaveLength(1), { timeout: 2000 });
    expect(gateway.opsCalls()[0].ops).toEqual([
      { op: 'interface.patch', interfaceId: iface.id, patch: { topics: [groupedInterface().topics![1]] } },
    ]);
    await waitFor(() => expect(getConnectSnapshot().interfaces[0].topics).toHaveLength(1), { timeout: 2000 });
    expect(gateway.interfaces[0].topics![0].signals![0].name).toBe('Pressure');
  });

  it('Remove group: cancel and topic settings', async () => {
    await showSignalGroups(); openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove group…' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 2000 });
    expect(gateway.opsCalls()).toHaveLength(0);
    openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Topic settings…' }));
    expect(screen.getByRole('dialog', { name: /Topic settings/ })).toBeTruthy();
  });

  it('Remove group: visible write errors', async () => {
    await showSignalGroups();
    route(path => path.endsWith('/config/ops') ? new Response(JSON.stringify({ error: 'Group removal refused' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }) : undefined);
    openGroupMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove group…' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove group' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Group removal refused'), { timeout: 2000 });
    expect(gateway.interfaces[0].topics).toHaveLength(2);
  });
});


describe('Sparkplug interface identity and creation', () => {
  it('keeps new Sparkplug creation behind the existing release gate', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    _store.set({ availableTypes: [{ type: 'MQTT', preset: 'SparkplugB', label: 'Sparkplug B (MQTT)', description: 'Read edge nodes', defaults: {} }] });
    render(wrap(<AddInterfaceDialog open onClose={vi.fn()} />));
    expect(screen.queryByTestId('add-interface-row-MQTT:SparkplugB')).toBeNull();
    expect(creation.create).not.toHaveBeenCalled();
  });
  it.each([undefined, ''])('recognizes legacy Sparkplug and SEW UDP with marker %s', preset => {
    expect(isSparkplugInterface({ ...iface, preset, topics: [{ topic: 'spBv1.0/DemoPlant/+/+/#', mode: 'SparkplugB' }] })).toBe(true);
    expect(isSewUdpInterface({ id: 'sew-udp-1', type: 'Udp', preset })).toBe(true);
    expect(isSparkplugInterface({ ...iface, id: 'sparkplugb-1', preset, topics: [] })).toBe(false);
    expect(isSparkplugInterface({ ...iface, preset, topics: [{ topic: 'spBv1.0/DemoPlant/+/+/#', mode: 'SparkplugB' }, { topic: 'rv/x', mode: 'Json' }] })).toBe(false);
  });
  it('uses explicit markers and the label delivered by CONNECT', () => {
    _store.set({ availableTypes: [{ type: 'MQTT', preset: 'SparkplugB', label: 'Sparkplug catalog label', description: 'Catalog description', defaults: {} }] });
    expect(isSparkplugInterface(iface)).toBe(true);
    expect(isSewUdpInterface({ type: 'Udp', id: 'custom', preset: 'SEW-UDP' })).toBe(true);
    expect(interfacePreset({ ...iface, preset: 'Other' })).toBe('Other');
    expect(interfaceTypeLabel(iface)).toBe('Sparkplug catalog label');
  });
  it('saves broker, login, preset and defaults with Add and browse; Advanced starts closed', async () => {
    const definition = { type: 'MQTT' as const, preset: 'SparkplugB', label: 'Sparkplug catalog label', description: 'Read edge nodes', defaults: {} };
    _store.set({ availableTypes: [definition] });
    creation.create.mockImplementation(async ({ interface: added }) => ({ interface: { ...added, signals: [] } }));
    const created = vi.fn();
    render(wrap(<AddInterfaceDialog open onClose={vi.fn()} onCreated={created} />));
    fireEvent.click(screen.getByTestId('add-interface-row-MQTT:SparkplugB'));
    expect(screen.getByRole('button', { name: 'Advanced' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('add-interface-allow-writes')).toBeNull();
    fireEvent.change(screen.getByLabelText('Broker URL'), { target: { value: 'mqtt://demo-broker:1883' } });
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'reader' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'demo-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    fireEvent.change(screen.getByLabelText('Group filter'), { target: { value: 'DemoPlant' } });
    fireEvent.click(screen.getByLabelText('Allow rebirth'));
    fireEvent.change(screen.getByLabelText('Rebirth interval (s)'), { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add and browse' }));
    await waitFor(() => expect(created).toHaveBeenCalledOnce());
    expect(creation.create).toHaveBeenLastCalledWith({ interface: expect.objectContaining({ type: 'MQTT', preset: 'SparkplugB', enabled: true,
      allowWebToPlc: false, brokerUrl: 'mqtt://demo-broker:1883', mqtt: expect.objectContaining({ username: 'reader', password: 'demo-secret',
        sparkplugDefaults: { groupFilter: 'DemoPlant', allowRebirth: true, rebirthMinIntervalSec: 45 } }) }) });
  });
  it('offers Browse in the interface menu with no containers and shows migration for mixed legacy MQTT', () => {
    const browse = vi.fn();
    render(wrap(<InterfaceCard iface={iface} overLimitSignals={[]} expanded={false} onToggle={vi.fn()} onSetEnabled={vi.fn()}
      onBrowse={browse} onImport={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />));
    expect(screen.queryByRole('button', { name: /^Browse/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Actions for interface '${iface.id}'` }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse signals…' }));
    expect(browse).toHaveBeenCalledOnce();
    cleanup();
    render(wrap(<SignalListView iface={{ ...iface, preset: '', topics: [{ topic: 'spBv1.0/DemoPlant/+/+/#', mode: 'SparkplugB' }, { topic: 'rv/x', mode: 'Json' }] }} overLimitSignals={[]} />));
    expect(screen.getByText('Move to a Sparkplug B interface')).toBeTruthy();
  });
  it('keeps existing container rebirth settings ahead of interface defaults', () => {
    const configured = { ...iface, mqtt: { sparkplugDefaults: { allowRebirth: true } }, topics: [{ topic: 'spBv1.0/DemoPlant/+/Line1-Edge/#', mode: 'SparkplugB' as const,
      sparkplug: { groupId: 'DemoPlant', edgeNodeId: 'Line1-Edge', allowRebirth: false, rebirthMinIntervalSec: 60 } }] };
    expect(sparkplugAllowsRebirth(configured, 'DemoPlant', 'Line1-Edge')).toBe(false);
    expect(sparkplugAllowsRebirth(configured, 'DemoPlant', 'Line2-Edge')).toBe(true);
  });
});

describe('Sparkplug browse snapshots', () => {
  it('shows cache immediately, then replaces it with the live answer and forwards every scope option', async () => {
    let finish!: (value: Response) => void;
    const live = new Promise<Response>(resolve => { finish = resolve; });
    const bodies: unknown[] = [];
    route((path, init) => {
      if (path.endsWith('/sparkplug-cache')) return json(snapshot([metric('Cached')]));
      if (path.endsWith('/start')) { bodies.push(JSON.parse(String(init?.body))); return live; }
    });
    setActiveInterface(iface.id);
    const options = { groupFilter: 'DemoPlant', edgeFilter: 'Line1-Edge', deviceFilter: 'Device1', search: 'Speed', rebirth: [{ group: 'DemoPlant', edge: 'Line1-Edge', confirmed: true }] };
    const pending = startDiscovery(iface.id, options);
    await waitFor(() => expect(getConnectSnapshot().discoveredSignals[0]?.protocolAddress).toContain('Cached'));
    expect(getConnectSnapshot().discoveryLoading).toBe(true);
    finish(json(snapshot([metric('Speed')])));
    await pending;
    expect(getConnectSnapshot().discoveredSignals.map(s => s.protocolAddress)).toEqual([metric('Speed').protocolAddress]);
    expect(bodies).toEqual([options]);
    expect(getConnectSnapshot().discoveryLoading).toBe(false);
  });
  it('does not let a late cache or an old interface answer replace a newer snapshot', async () => {
    let finishCache!: (value: Response) => void;
    route(path => {
      if (path.endsWith('/sparkplug-cache')) return new Promise<Response>(resolve => { finishCache = resolve; });
      if (path.endsWith('/start')) return json(snapshot([metric('Live')]));
    });
    setActiveInterface(iface.id);
    await startDiscovery(iface.id);
    finishCache(json(snapshot([metric('Old')])));
    await act(async () => { await Promise.resolve(); });
    expect(getConnectSnapshot().discoveredSignals[0]?.protocolAddress).toContain('Live');
    setActiveInterface(null);
    expect(getConnectSnapshot().discoverySparkplug).toBeUndefined();
  });
  it('builds group, edge, device and metric folders, searches collapsed paths and selects whole folders', () => {
    const result = snapshot([metric('Folder/Speed'), metric('Folder/Temperature'), metric('Other/Pressure')]);
    const mapped = result.signals!.map(mapDiscoveredSignal);
    const tree = sparkplugBrowseRows(mapped, result.sparkplug!);
    expect(tree.filter(r => r.kind === 'header').map(r => r.label)).toEqual(['DemoPlant', 'Line1-Edge', 'Device1']);
    expect(tree.some(r => r.kind === 'signal')).toBe(false);
    expect(sparkplugBrowseRows(mapped, result.sparkplug!, new Set(), 'folder/speed').filter(r => r.kind === 'signal')).toHaveLength(1);
    show(result);
    fireEvent.click(screen.getByRole('button', { name: 'Expand Device1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Folder' }));
    expect(getConnectSnapshot().discoveredSignals.filter(s => s.selected).map(s => s.displayName)).toEqual(['Folder_Speed', 'Folder_Temperature']);
    fireEvent.change(screen.getByLabelText('Search metrics'), { target: { value: 'Other/Pressure' } });
    expect(screen.getByRole('checkbox', { name: 'Select Other_Pressure' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Select Folder_Speed' })).toBeNull();
  });
  it('virtualizes 20000 metrics and finds a metric inside a collapsed folder', () => {
    const metrics = Array.from({ length: 20000 }, (_, i) => metric(`Folder/M${String(i).padStart(5, '0')}`));
    show(snapshot(metrics));
    fireEvent.change(screen.getByLabelText('Search metrics'), { target: { value: 'M19999' } });
    expect(screen.getByRole('checkbox', { name: 'Select Folder_M19999' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search metrics'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Expand Device1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand Folder' }));
    expect(document.querySelectorAll('[data-browse-row="signal"]').length).toBeLessThan(100);
    expect(document.querySelectorAll('[data-browse-row="signal"]').length).toBeGreaterThan(0);
    expect(screen.queryByRole('checkbox', { name: 'Select Folder_M19999' })).toBeNull();
  });
  it('keeps node metric folders separate from identically named devices and selects only device metrics', () => {
    const nodeMetric = { ...metric('Device1/NodeMetric'), protocolAddress: 'DemoPlant/Line1-Edge/-/Device1/NodeMetric',
      browsePath: 'DemoPlant/Line1-Edge/-/Device1/NodeMetric' };
    const deviceMetric = metric('DeviceMetric');
    const result = snapshot([nodeMetric, deviceMetric]);
    result.sparkplug!.nodes[0].metrics = [nodeMetric];
    result.sparkplug!.nodes[1].metrics = [deviceMetric];
    const rows = sparkplugBrowseRows(result.signals!.map(mapDiscoveredSignal), result.sparkplug!, new Set(), 'Metric');
    const folders = rows.filter(r => r.kind === 'header' && r.label === 'Device1');
    expect(folders).toHaveLength(2);
    expect(new Set(rows.map(r => r.key)).size).toBe(rows.length);
    expect(folders.map(r => r.kind === 'header' ? r.signals.map(s => s.protocolAddress) : [])).toEqual(
      expect.arrayContaining([[nodeMetric.protocolAddress], [deviceMetric.protocolAddress]]));
    show(result);
    expect(screen.getByRole('button', { name: 'Expand Node metrics' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Device1' }));
    expect(getConnectSnapshot().discoveredSignals.filter(s => s.selected).map(s => s.protocolAddress)).toEqual([deviceMetric.protocolAddress]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Node metrics' }));
    expect(getConnectSnapshot().discoveredSignals.filter(s => s.selected)).toHaveLength(2);
  });
  it('reuses discovery structure for selection clones but invalidates changed metric data', () => {
    const original = [mapDiscoveredSignal(metric())];
    expect(discoverySignalStructure(original, [{ ...original[0], selected: true }])).toBe(original);
    const changed = [{ ...original[0], currentValue: 99 }];
    expect(discoverySignalStructure(original, changed)).toBe(changed);
    const renamed = [{ ...original[0], browsePath: 'Other/Folder' }];
    expect(discoverySignalStructure(original, renamed)).toBe(renamed);
    expect(discoverySignalStructure(original, [])).toEqual([]);
  });
  it('keeps tree sorting and virtualizer measurements when selecting among 20000 metrics', () => {
    const metrics = Array.from({ length: 20000 }, (_, i) => metric(`Folder/M${String(i).padStart(5, '0')}`));
    show(snapshot(metrics));
    fireEvent.change(screen.getByLabelText('Search metrics'), { target: { value: 'M19999' } });
    const checkbox = screen.getByRole('checkbox', { name: 'Select Folder_M19999' });
    const cachedMeasurements = measurements.current!.measurementsCache;
    expect(cachedMeasurements.length).toBeGreaterThan(0);
    measurements.measure.mockClear();
    const sort = vi.spyOn(String.prototype, 'localeCompare');
    fireEvent.click(checkbox);
    expect((checkbox as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('button', { name: 'Add to signals (1)' })).toBeTruthy();
    expect(sort).not.toHaveBeenCalled();
    expect(measurements.measure).not.toHaveBeenCalled();
    expect(measurements.current!.measurementsCache).toBe(cachedMeasurements);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Folder' }));
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect(measurements.measure).not.toHaveBeenCalled();
    expect(getConnectSnapshot().discoveredSignals.some(s => s.selected)).toBe(false);
  });
  it('sends search to CONNECT before truncation and lets the returned metric be selected', async () => {
    const result = snapshot([metric()]); result.sparkplug!.truncated = true;
    const queries: string[] = [];
    route((path, _init, url) => {
      if (path.endsWith('/sparkplug-cache')) { queries.push(url.searchParams.get('search') ?? ''); return json(snapshot([metric('Folder/LastMetric')])); }
      if (path.endsWith('/start')) throw new Error('Searching must not start a live discovery');
    });
    show(result);
    expect(screen.getByText(/Snapshot truncated/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search metrics'), { target: { value: 'LastMetric' } });
    await waitFor(() => expect(queries).toEqual(['LastMetric']));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Folder_LastMetric' }));
    expect(getConnectSnapshot().discoveredSignals[0].selected).toBe(true);
  });
  it('uses only cache queries for multiple searches during a pending live browse', async () => {
    const result = snapshot([metric()]); result.sparkplug!.truncated = true;
    const queries: string[] = [];
    const liveSignals: AbortSignal[] = [];
    let finish!: (value: Response) => void;
    route((path, init, url) => {
      if (path.endsWith('/sparkplug-cache')) {
        const search = url.searchParams.get('search') ?? '';
        queries.push(search);
        return json(search ? snapshot([metric(search)]) : result);
      }
      if (path.endsWith('/start')) {
        liveSignals.push(init!.signal!);
        return new Promise<Response>(resolve => { finish = resolve; });
      }
    });
    show(result);
    let pending!: Promise<void>;
    act(() => { pending = startDiscovery(iface.id); });
    await waitFor(() => expect(queries).toEqual(['']));
    for (const search of ['First', 'Second', 'Latest']) {
      fireEvent.change(screen.getByLabelText('Search metrics'), { target: { value: search } });
      await waitFor(() => expect(queries).toContain(search));
    }
    expect(liveSignals).toHaveLength(1);
    expect(liveSignals[0].aborted).toBe(true);
    await act(async () => { finish(json(snapshot([metric('ObsoleteLive')]))); await pending; });
    expect(getConnectSnapshot().discoveredSignals[0].displayName).toBe('Latest');
    expect(getConnectSnapshot().discoveryLoading).toBe(false);
  });
  it('applies group, edge and device filters locally and forwards them to cache and live browse', async () => {
    const result = snapshot([metric('Speed'), { ...metric('OtherDevice'), protocolAddress: 'DemoPlant/Line1-Edge/Device2/OtherDevice' },
      { ...metric('OtherEdge'), protocolAddress: 'DemoPlant/Line2-Edge/Device1/OtherEdge' }]);
    const queries: Record<string, string>[] = [];
    const bodies: unknown[] = [];
    route((path, init, url) => {
      if (path.endsWith('/sparkplug-cache')) { queries.push(Object.fromEntries(url.searchParams)); return json(result); }
      if (path.endsWith('/start')) { bodies.push(JSON.parse(String(init?.body))); return json(result); }
    });
    show(result);
    fireEvent.change(screen.getByLabelText('Group filter'), { target: { value: 'DemoPlant' } });
    fireEvent.change(screen.getByLabelText('Edge filter'), { target: { value: 'Line1-Edge' } });
    fireEvent.change(screen.getByLabelText('Device filter'), { target: { value: 'Device1' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Device1' }));
    expect(getConnectSnapshot().discoveredSignals.filter(s => s.selected).map(s => s.displayName)).toEqual(['Speed']);
    await waitFor(() => expect(queries).toEqual([{ groupFilter: 'DemoPlant', edgeFilter: 'Line1-Edge', deviceFilter: 'Device1' }]));
    await waitFor(() => expect(getConnectSnapshot().discoveryLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    await waitFor(() => expect(bodies).toEqual([{ groupFilter: 'DemoPlant', edgeFilter: 'Line1-Edge', deviceFilter: 'Device1', search: '' }]));
    expect(queries).toHaveLength(2);
    expect(queries[1]).toEqual(queries[0]);
    fireEvent.change(screen.getByLabelText('Edge filter'), { target: { value: 'OtherEdge' } });
    expect(screen.queryByRole('checkbox', { name: 'Select folder Device1' })).toBeNull();
  });
  it.each(['close', 'unmount', 'interface', 'gateway'])('aborts and invalidates a live request on %s', async action => {
    let signal!: AbortSignal;
    let finish!: (value: Response) => void;
    route((path, init) => {
      if (path.endsWith('/sparkplug-cache')) return json(snapshot());
      if (path.endsWith('/start')) { signal = init!.signal!; return new Promise<Response>(resolve => { finish = resolve; }); }
    });
    const rendered = show();
    let pending!: Promise<void>;
    act(() => { pending = startDiscovery(iface.id); });
    await waitFor(() => expect(signal).toBeDefined());
    act(() => {
      if (action === 'close') rendered.rerender(wrap(<BrowseWindow open={false} onClose={vi.fn()} />));
      else if (action === 'unmount') rendered.unmount();
      else if (action === 'interface') setActiveInterface('other-interface');
      else { setServerUrl('http://other-gw.test:5100'); _store.set({ activeInterfaceId: iface.id, interfaces: [{ ...iface }] }); }
    });
    expect(signal.aborted).toBe(true);
    await act(async () => { finish(json(snapshot([metric('ObsoleteLive')]))); await pending; });
    expect(getConnectSnapshot().discoveredSignals.some(s => s.displayName === 'ObsoleteLive')).toBe(false);
    expect(getConnectSnapshot().discoveryLoading).toBe(false);
  });
});

describe('Sparkplug resend confirmation', () => {
  it.each(['Cancel', 'Close', 'Escape'])('browser: %s cancels consent, restores focus and consumes exactly one Escape', async action => {
    const onClose = vi.fn();
    setActiveInterface(iface.id); _store.set({ discoverySparkplug: snapshot().sparkplug });
    render(wrap(<BrowseWindow open onClose={onClose} />));
    const trigger = screen.getByRole('button', { name: 'Ask to resend' });
    const browseEntry = topEntry()!;
    expect(browseEntry.kind).toBe('floating');
    const closeBelow = vi.spyOn(browseEntry, 'close').mockImplementation(() => {});
    await userEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Ask "Line1-Edge" to resend its metric list?' });
    expect(topEntry()?.ownedByMui).toBe(true);
    if (action === 'Escape') await userEvent.keyboard('{Escape}');
    else await userEvent.click(within(dialog).getByRole('button', { name: action }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onClose).not.toHaveBeenCalled();
    expect(closeBelow).not.toHaveBeenCalled();
    expect(topEntry()).toBe(browseEntry);
    expect(trigger.isConnected).toBe(true);
    expect(gateway.calls.some(c => c.path.includes('/discover/'))).toBe(false);
  });
  it.each([false, true])('discards consent on gateway change with the same interface id (return to original gateway: %s)', async returnToOriginal => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Ask to resend' }));
    expect(screen.getByRole('button', { name: 'Ask once' })).toBeTruthy();
    act(() => {
      setServerUrl('http://other-gw.test:5100');
      if (returnToOriginal) setServerUrl('http://gw.test:5100');
      _store.set({ interfaces: [{ ...iface }], activeInterfaceId: iface.id });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(gateway.calls.some(c => c.path.includes('/discover/'))).toBe(false);
  });
  it.each(['bind', 'worker'])('discards pending %s follow-ups after switching gateways with the same interface id', async phase => {
    gateway.interfaces[0].mqtt = { sparkplugDefaults: { allowRebirth: true } }; await fetchInterfaces();
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const requests: string[] = [];
    route(path => {
      if (!path.includes('/discover/')) return;
      requests.push(path);
      if (path.endsWith('/bind')) return phase === 'bind' ? pending : json({ success: true });
      if (path.endsWith('/sparkplug-rebirth')) return pending;
      return json(snapshot([metric()]));
    });
    show(snapshot([metric()]));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Device1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to signals (1)' }));
    await waitFor(() => expect(requests.some(p => p.endsWith(phase === 'bind' ? '/bind' : '/sparkplug-rebirth'))).toBe(true));
    const count = requests.length;
    const replacement = snapshot([metric('NewGateway')]);
    act(() => {
      setServerUrl('http://other-gw.test:5100');
      _store.set({ interfaces: [{ ...iface }], activeInterfaceId: iface.id,
        discoveredSignals: replacement.signals!.map(mapDiscoveredSignal), discoverySparkplug: replacement.sparkplug });
    });
    await act(async () => {
      finish(json(phase === 'bind' ? { success: true } : { rebirth: [{ group: 'DemoPlant', edge: 'OldEdge', slotWaitMs: 0, answeredAfterMs: 800 }] }));
      await pending;
    });
    expect(requests).toHaveLength(count);
    expect(getConnectSnapshot().discoveredSignals[0].displayName).toBe('NewGateway');
    expect(screen.queryByText(/OldEdge/)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it.each(['Cancel', 'Close', 'Escape'])('%s cancels without sending, returns focus and leaves Browse open (W4/W8/W10)', async action => {
    const onClose = vi.fn();
    setActiveInterface(iface.id); _store.set({ discoverySparkplug: snapshot().sparkplug });
    render(wrap(<BrowseWindow open onClose={onClose} />));
    const trigger = screen.getByRole('button', { name: 'Ask to resend' });
    trigger.focus(); fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Ask "Line1-Edge" to resend its metric list?' });
    expect(within(dialog).getByText(/No value is written to any PLC/)).toBeTruthy();
    if (action === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
    else fireEvent.click(within(dialog).getByRole('button', { name: action }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(onClose).not.toHaveBeenCalled();
    expect(gateway.calls.some(c => c.path.includes('/discover/'))).toBe(false);
  });
  it('sends exactly one confirmed request and displays answer time and metric count', async () => {
    const requests: unknown[] = [];
    route((path, init) => {
      if (path.endsWith('/sparkplug-cache')) return json(snapshot());
      if (path.endsWith('/start')) {
        requests.push(JSON.parse(String(init?.body)));
        const answer = snapshot([metric()]);
        answer.sparkplug!.nodes[0] = node({ birthThisSession: true, status: 'Online', metrics: [metric()],
          rebirth: { group: 'DemoPlant', edge: 'Line1-Edge', slotWaitMs: 30000, sentAt: new Date().toISOString(), answeredAfterMs: 800 } });
        return json(answer);
      }
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Ask to resend' }));
    expect(requests).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Ask once' }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({ rebirth: [{ group: 'DemoPlant', edge: 'Line1-Edge', confirmed: true }] });
    expect(await screen.findByText(/Line1-Edge answered after 0.8 s/)).toBeTruthy();
  });
  it('shows the no-answer NCMD hint and the remaining throttle time', () => {
    const result = snapshot();
    result.sparkplug!.nodes[0].rebirth = { group: 'DemoPlant', edge: 'Line1-Edge', sentAt: new Date().toISOString(), answeredAfterMs: null, slotWaitMs: 25000 };
    show(result);
    expect(screen.getByText(/publish rights on spBv1.0\/DemoPlant\/NCMD\/#/)).toBeTruthy();
    expect(screen.getByText(/Retry in 25 s/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Ask to resend' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it.each([false, true])('after Add, the worker resend requires consent when allowRebirth=%s', async allow => {
    gateway.interfaces[0].mqtt = { sparkplugDefaults: { allowRebirth: allow } }; await fetchInterfaces();
    const requests: unknown[] = [];
    route((path, init) => {
      if (path.endsWith('/bind')) return json({ success: true });
      if (path.endsWith('/sparkplug-cache') || path.endsWith('/start')) return json(snapshot([metric()]));
      if (path.endsWith('/sparkplug-rebirth')) { requests.push(JSON.parse(String(init?.body))); return json({ rebirth: [] }); }
    });
    show(snapshot([metric()]));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Device1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to signals (1)' }));
    if (!allow) {
      const dialog = await screen.findByRole('dialog', { name: 'Signals added. Ask Line1-Edge once to resend so values start?' });
      expect(requests).toEqual([]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Ask once' }));
    }
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEqual({ rebirth: [{ group: 'DemoPlant', edge: 'Line1-Edge', confirmed: !allow }] });
  });
  it('cancelling after Add leaves names waiting for BIRTH and sends no worker request', async () => {
    const requests: unknown[] = [];
    route((path, init) => {
      if (path.endsWith('/bind')) return json({ success: true });
      if (path.endsWith('/sparkplug-cache') || path.endsWith('/start')) return json(snapshot([metric()]));
      if (path.endsWith('/sparkplug-rebirth')) { requests.push(init?.body); return json({ rebirth: [] }); }
    });
    show(snapshot([metric()]));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Device1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to signals (1)' }));
    const dialog = await screen.findByRole('dialog', { name: /Signals added/ });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByText('Names known, waiting for BIRTH')).toBeTruthy());
    expect(requests).toEqual([]);
  });
  it.each([
    { answeredAfterMs: 800, sentAt: '2026-12-07T10:00:00Z', slotWaitMs: 30000, note: 'Waiting for BIRTH', expected: 'BIRTH received after 0.8 s.' },
    { answeredAfterMs: 0, sentAt: '2026-12-07T10:00:00Z', slotWaitMs: 30000, expected: 'BIRTH received after 0.0 s.' },
    { sentAt: '2026-12-07T10:00:00Z', slotWaitMs: 30000, expected: 'Resend requested; waiting for BIRTH.' },
    { slotWaitMs: 4200, expected: 'Retry in 5 s' },
    { slotWaitMs: 0, note: 'Publish refused', expected: 'Resend failed. Publish refused' },
  ])('reports worker outcome: $expected', async ({ expected, ...outcome }) => {
    gateway.interfaces[0].mqtt = { sparkplugDefaults: { allowRebirth: true } }; await fetchInterfaces();
    route(path => {
      if (path.endsWith('/bind')) return json({ success: true });
      if (path.endsWith('/sparkplug-cache') || path.endsWith('/start')) return json(snapshot([metric()]));
      if (path.endsWith('/sparkplug-rebirth')) return json({ rebirth: [{ group: 'DemoPlant', edge: 'Line1-Edge', ...outcome }] });
    });
    show(snapshot([metric()]));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select folder Device1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to signals (1)' }));
    expect(await screen.findByText(`Line1-Edge: ${expected}`)).toBeTruthy();
    if (outcome.answeredAfterMs != null) expect(screen.queryByText(/Line1-Edge: Resend requested/)).toBeNull();
  });
});

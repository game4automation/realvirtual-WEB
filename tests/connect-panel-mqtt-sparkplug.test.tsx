// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2595 Phase 3 — MQTT Sparkplug B in the CONNECT panel (WEB side).
 *
 * Claims: the legacy Sparkplug B mode and "Add Sparkplug B group…" exist only behind the release gate
 * `connect.mqttSparkplugB`; the topic dialog saves the `sparkplug` settings through ONE
 * `container.replace` WITH the current topic (review P2: CONNECT's `topic-exists` /
 * `sparkplug-overlap` surface as errors) and validates the Group ID / rebirth interval before
 * anything is sent; group / edge node of a container with bound signals are locked, in the dialog
 * and in the ops path (review P1); the create action adds ONE container through `/config/ops`
 * `container.replace` without `topic`; the browse window keeps two signals with the same address
 * in different containers apart (identity = topic + protocolAddress, R1-7), binds with `topic`,
 * counts bound container signals as admitted (P3), keys every folder once (P4) and names the
 * holder on `address-already-bound` (P5); discovery `notes` appear.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  _resetConnectStore, fetchInterfaces, setServerUrl, setActiveInterface, startDiscovery, getConnectSnapshot,
  humanizeConnectError,
} from '../src/core/hmi/connect-store';
import { updateMqttTopic, SPARKPLUG_IDS_LOCKED_HINT } from '../src/core/hmi/connect-signal-ops';
import { updateSparkplugContainer } from '../src/core/hmi/connect-sparkplug';
import { _setLicenseSnapshotForTests, clearLicenseStatus } from '../src/core/hmi/license-store';
import type { ConnectInterface, ConnectMqttTopic, DiscoveredSignal } from '../src/core/hmi/connect-types';
import { MqttTopicEditDialog } from '../src/core/hmi/connect/MqttTopicEditDialog';
import { SignalListView } from '../src/core/hmi/connect/SignalListView';
import { BrowseWindow, browseRows } from '../src/core/hmi/connect/BrowseWindow';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';

const GATE = 'connect.mqttSparkplugB';

const viewerStub = {
  signalStore: null,
  registry: null,
  signalBindingManager: undefined,
} as unknown as RVViewer;

function wrap(children: React.ReactNode) {
  return (
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewerStub}>{children}</RVViewerProvider>
    </ThemeProvider>
  );
}

const SPARKPLUG_TOPIC: ConnectMqttTopic = {
  topic: 'spBv1.0/Old/+/+/#',
  mode: 'SparkplugB',
  sparkplug: { groupId: 'Old', edgeNodeId: '', allowRebirth: false, rebirthMinIntervalSec: 30 },
  signals: [],
};

function mqtt(topics: ConnectMqttTopic[] = []): ConnectInterface {
  return { id: 'mqtt-1', type: 'MQTT', enabled: true, brokerUrl: 'mqtt://broker', topics, signals: [] };
}

async function gatewayWith(iface: ConnectInterface): Promise<FakeGateway> {
  const gateway = installFakeGateway({ interfaces: [iface] });
  await fetchInterfaces();
  return gateway;
}

const releaseGate = () => vi.stubGlobal('__RV_RELEASED_GATES__', [GATE]);
const closeGate = () => vi.stubGlobal('__RV_RELEASED_GATES__', []);

beforeEach(() => { localStorage.clear(); _resetConnectStore(); setServerUrl('http://gw.test:5100'); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); _resetConnectStore(); clearLicenseStatus(); });

// ── Gate ────────────────────────────────────────────────────────────────────

describe('release gate connect.mqttSparkplugB', () => {
  it('hides the Sparkplug B mode and the create action while the gate is closed', async () => {
    closeGate();
    await gatewayWith(mqtt());
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={{ topic: 'rv/x', mode: 'Single', signals: [] }} onClose={() => {}} />));
    fireEvent.mouseDown(screen.getByLabelText('Mode'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Json' })).toBeTruthy());
    expect(screen.queryByRole('option', { name: 'Sparkplug B' })).toBeNull();
    cleanup();

    render(wrap(<div style={{ height: 400, display: 'flex', flexDirection: 'column' }}><SignalListView iface={mqtt()} overLimitSignals={[]} /></div>));
    expect(screen.queryByRole('button', { name: 'Add Sparkplug B group…' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Signal options for 'mqtt-1'" }));
    await waitFor(() => expect(screen.getByRole('menu')).toBeTruthy());
    expect(screen.queryByRole('menuitem', { name: 'Add Sparkplug B group…' })).toBeNull();
  });

  it('keeps Sparkplug out of standard MQTT even when its gate is open', async () => {
    releaseGate();
    await gatewayWith(mqtt());
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={{ topic: 'rv/x', mode: 'Single', signals: [] }} onClose={() => {}} />));
    fireEvent.mouseDown(screen.getByLabelText('Mode'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Json' })).toBeTruthy());
    expect(screen.queryByRole('option', { name: 'Sparkplug B' })).toBeNull();
    cleanup();
    render(wrap(<div style={{ height: 400, display: 'flex', flexDirection: 'column' }}><SignalListView iface={mqtt()} overLimitSignals={[]} /></div>));
    fireEvent.click(screen.getByRole('button', { name: "Signal options for 'mqtt-1'" }));
    await waitFor(() => expect(screen.getByRole('menu')).toBeTruthy());
    expect(screen.queryByRole('menuitem', { name: /Add Sparkplug B group/ })).toBeNull();
  });

  it('still shows the mode of an existing Sparkplug B container with the gate closed', async () => {
    closeGate();
    await gatewayWith(mqtt([SPARKPLUG_TOPIC]));
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={SPARKPLUG_TOPIC} onClose={() => {}} />));
    expect(screen.getByRole('textbox', { name: /Group ID/ })).toBeTruthy();
    expect(screen.getByTestId('sparkplug-topic-filter').textContent).toBe('spBv1.0/Old/+/+/#');
  });
});

// ── Topic dialog: save + validation ─────────────────────────────────────────

describe('MqttTopicEditDialog — Sparkplug B fields', () => {
  it('saves group, edge node, rebirth and interval through ONE container.replace with the current topic', async () => {
    releaseGate();
    const gateway = await gatewayWith(mqtt([SPARKPLUG_TOPIC]));
    const onClose = vi.fn();
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={SPARKPLUG_TOPIC} onClose={onClose} />));

    fireEvent.change(screen.getByRole('textbox', { name: /Group ID/ }), { target: { value: 'Contoso' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Edge Node ID/ }), { target: { value: 'FA-11' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow rebirth' }));
    fireEvent.change(screen.getByRole('textbox', { name: /Rebirth interval \(s\)/ }), { target: { value: '60' } });
    // The topic is shown as the derived filter, never as a free text field.
    expect(screen.getByTestId('sparkplug-topic-filter').textContent).toBe('spBv1.0/Contoso/+/FA-11/#');
    expect(screen.queryByRole('textbox', { name: /^Topic/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // Review P2: never an interface.patch — that would skip CONNECT's collision checks.
    const ops = gateway.opsCalls().flatMap(c => c.ops);
    expect(ops.map(op => op.op)).toEqual(['container.replace']);
    expect(ops[0].topic).toBe('spBv1.0/Old/+/+/#');
    expect(ops[0].topicConfig?.topic).toBe('spBv1.0/Contoso/+/FA-11/#');
    expect(ops[0].topicConfig?.sparkplug).toEqual({ groupId: 'Contoso', edgeNodeId: 'FA-11', allowRebirth: true, rebirthMinIntervalSec: 60 });
    await waitFor(() => expect(getConnectSnapshot().interfaces[0].topics?.map(t => t.topic)).toEqual(['spBv1.0/Contoso/+/FA-11/#']));
  });

  it('locks the mode when the Sparkplug container has bound metrics', async () => {
    releaseGate();
    const topic: ConnectMqttTopic = { ...SPARKPLUG_TOPIC, signals: [
      { name: 'Speed', type: 'PLCOutputFloat', dataType: 'Real', protocolAddress: 'Old/Line1-Edge/-/Speed', record: false },
    ] };
    const gateway = await gatewayWith(mqtt([topic]));
    const onClose = vi.fn();
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={topic} onClose={onClose} />));
    expect(screen.getByRole('combobox', { name: 'Mode' }).getAttribute('aria-disabled')).toBe('true');
    await expect(updateMqttTopic('mqtt-1', topic.topic, { mode: 'Single' })).rejects.toThrow('sparkplug-mode-locked');
    expect(gateway.opsCalls()).toHaveLength(0);
  });

  it('refuses an empty Group ID and an out-of-range rebirth interval without sending anything', async () => {
    releaseGate();
    const gateway = await gatewayWith(mqtt());
    const onClose = vi.fn();
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={null} createSparkplug onClose={onClose} />));

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/sparkplug-group-required/));

    fireEvent.change(screen.getByRole('textbox', { name: /Group ID/ }), { target: { value: 'Line/1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/sparkplug-group-required/));

    fireEvent.change(screen.getByRole('textbox', { name: /Group ID/ }), { target: { value: 'Contoso' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Rebirth interval \(s\)/ }), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/sparkplug-rebirth-interval/));

    expect(onClose).not.toHaveBeenCalled();
    expect(gateway.opsCalls()).toHaveLength(0);
  });
});

// ── Review P1: bound containers keep group / edge node ──────────────────────

const BOUND_TOPIC: ConnectMqttTopic = {
  ...SPARKPLUG_TOPIC,
  signals: [{ name: 'Length', type: 'PLCOutputFloat', protocolAddress: 'Old/FA-11/-/Length', record: false }],
};

describe('MqttTopicEditDialog — Sparkplug B container with bound signals (review P1)', () => {
  it('locks Group ID and Edge Node ID with a hint, and still saves the other settings with the signals', async () => {
    releaseGate();
    const gateway = await gatewayWith(mqtt([BOUND_TOPIC]));
    const onClose = vi.fn();
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={BOUND_TOPIC} onClose={onClose} />));

    expect((screen.getByRole('textbox', { name: /Group ID/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('textbox', { name: /Edge Node ID/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getAllByText(SPARKPLUG_IDS_LOCKED_HINT)).toHaveLength(2);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow rebirth' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [op] = gateway.opsCalls().flatMap(c => c.ops);
    expect(op.op).toBe('container.replace');
    expect(op.topic).toBe(BOUND_TOPIC.topic);
    expect(op.topicConfig?.topic).toBe(BOUND_TOPIC.topic);
    expect(op.topicConfig?.sparkplug).toEqual({ groupId: 'Old', edgeNodeId: '', allowRebirth: true, rebirthMinIntervalSec: 30 });
    expect(op.topicConfig?.signals?.map(s => [s.name, s.protocolAddress])).toEqual([['Length', 'Old/FA-11/-/Length']]);
  });

  it('keeps an empty container fully editable', async () => {
    releaseGate();
    await gatewayWith(mqtt([SPARKPLUG_TOPIC]));
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={SPARKPLUG_TOPIC} onClose={() => {}} />));
    expect((screen.getByRole('textbox', { name: /Group ID/ }) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole('textbox', { name: /Edge Node ID/ }) as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByText(SPARKPLUG_IDS_LOCKED_HINT)).toBeNull();
  });

  it('refuses a group or edge node change of a bound container in the ops path, without sending anything', async () => {
    releaseGate();
    const gateway = await gatewayWith(mqtt([BOUND_TOPIC]));
    const settings = BOUND_TOPIC.sparkplug!;
    await expect(updateMqttTopic('mqtt-1', BOUND_TOPIC.topic, { mode: 'SparkplugB', sparkplug: { ...settings, groupId: 'New' } }))
      .rejects.toThrow(/sparkplug-ids-locked/);
    await expect(updateSparkplugContainer('mqtt-1', BOUND_TOPIC.topic, { ...settings, edgeNodeId: 'FA-12' }))
      .rejects.toThrow(/sparkplug-ids-locked/);
    expect(gateway.opsCalls()).toHaveLength(0);
    expect(gateway.configPuts()).toHaveLength(0);
    expect(getConnectSnapshot().interfaces[0].topics?.map(t => [t.topic, t.sparkplug?.groupId, t.sparkplug?.edgeNodeId]))
      .toEqual([[BOUND_TOPIC.topic, 'Old', '']]);
  });
});

// ── Review P2: collisions surface in the dialog ─────────────────────────────

describe('MqttTopicEditDialog — Sparkplug B collisions (review P2)', () => {
  const G1_TOPIC: ConnectMqttTopic = { ...SPARKPLUG_TOPIC, topic: 'spBv1.0/G1/+/+/#', sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'G1' } };
  const G2_TOPIC: ConnectMqttTopic = { ...SPARKPLUG_TOPIC, topic: 'spBv1.0/G2/+/+/#', sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'G2' } };

  it('shows topic-exists when G1 is changed to the group of the existing G2 and leaves both containers alone', async () => {
    releaseGate();
    const gateway = await gatewayWith(mqtt([G1_TOPIC, G2_TOPIC]));
    const onClose = vi.fn();
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={G1_TOPIC} onClose={onClose} />));
    fireEvent.change(screen.getByRole('textbox', { name: /Group ID/ }), { target: { value: 'G2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/topic-exists/));
    expect(onClose).not.toHaveBeenCalled();
    expect(gateway.opsCalls().flatMap(c => c.ops).map(op => op.op)).toEqual(['container.replace']);
    expect(getConnectSnapshot().interfaces[0].topics?.map(t => t.topic)).toEqual([G1_TOPIC.topic, G2_TOPIC.topic]);
  });

  it('shows sparkplug-overlap when CONNECT rejects an overlapping container', async () => {
    releaseGate();
    const gateway = await gatewayWith(mqtt([G1_TOPIC]));
    const overlap = "sparkplug-overlap: 'mqtt-1' Sparkplug container group 'G1', edge node 'FA-11' overlaps the container group 'G1', edge node '*'; use one container per group or distinct concrete edge nodes.";
    gateway.failOps.push({ status: 400, body: { code: 'ops-rejected', error: 'rejected', errors: [overlap], results: [] } });
    const onClose = vi.fn();
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={G1_TOPIC} onClose={onClose} />));
    fireEvent.change(screen.getByRole('textbox', { name: /Edge Node ID/ }), { target: { value: 'FA-11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/sparkplug-overlap/));
    expect(onClose).not.toHaveBeenCalled();
  });
});

// ── Create action ───────────────────────────────────────────────────────────

describe('SignalListView — Add Sparkplug B group…', () => {
  it('offers primary Browse signals… without requiring a group and a centered primary AddActionButton', async () => {
    releaseGate();
    const iface: ConnectInterface = { ...mqtt(), preset: 'SparkplugB' };
    await gatewayWith(iface);
    const browse = vi.fn();
    render(wrap(<div style={{ height: 400, display: 'flex', flexDirection: 'column' }}><SignalListView iface={iface} overLimitSignals={[]} onBrowse={browse} /></div>));
    const primary = screen.getByRole('button', { name: 'Browse signals…' });
    expect(primary.classList.contains('MuiButton-contained')).toBe(true);
    const secondary = screen.getByRole('button', { name: 'Add Sparkplug B group…' });
    expect(secondary.hasAttribute('data-rv-add-action')).toBe(true);
    expect(secondary.classList.contains('MuiButton-contained')).toBe(true);
    const row = secondary.closest<HTMLElement>('.rv-add-action-row')!;
    expect(row).toBeTruthy();
    const rowBounds = row.getBoundingClientRect();
    const buttonBounds = secondary.getBoundingClientRect();
    expect(buttonBounds.left + buttonBounds.width / 2).toBeCloseTo(rowBounds.left + rowBounds.width / 2, 0);
    expect(buttonBounds.top).toBeGreaterThanOrEqual(primary.getBoundingClientRect().bottom);
    fireEvent.click(primary);
    expect(browse).toHaveBeenCalledOnce();
    expect(browse).toHaveBeenCalledWith(undefined);
    fireEvent.click(secondary);
    expect(screen.getByRole('dialog', { name: 'Add Sparkplug B group' })).toBeTruthy();
  });

  it('refuses a second container for the same group instead of replacing the first', async () => {
    releaseGate();
    const existing: ConnectMqttTopic = { ...SPARKPLUG_TOPIC, topic: 'spBv1.0/Contoso/+/+/#', sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'Contoso' } };
    const gateway = await gatewayWith(mqtt([existing]));
    render(wrap(<MqttTopicEditDialog open interfaceId="mqtt-1" topic={null} createSparkplug onClose={() => {}} />));
    fireEvent.change(screen.getByRole('textbox', { name: /Group ID/ }), { target: { value: 'Contoso' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/topic-exists/));
    expect(gateway.opsCalls()).toHaveLength(0);
  });
});

// ── Browse: identity, bind with topic, notes ───────────────────────────────

const G1 = 'spBv1.0/G1/+/+/#';
const G2 = 'spBv1.0/G2/+/+/#';

/** Route `/discover/...` to the given answers and everything else to the fake gateway. */
function routeDiscovery(start: unknown, bindAnswer?: { status: number; body: unknown }): { binds: unknown[] } {
  const binds: unknown[] = [];
  const spy = globalThis.fetch as unknown as Mock;
  const fake = spy.getMockImplementation()!;
  spy.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(typeof url === 'string' ? url : url.toString()).pathname;
    const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
    if (path === '/discover/mqtt-1/start') return json(start);
    if (path === '/discover/mqtt-1/bind') {
      binds.push(JSON.parse(String(init?.body)));
      return bindAnswer ? json(bindAnswer.body, bindAnswer.status) : json({ success: true });
    }
    return fake(url, init);
  });
  return { binds };
}

describe('BrowseWindow — Sparkplug B discovery', () => {
  it('offers no automatic bind without a unique symbol', async () => {
    await gatewayWith(mqtt());
    routeDiscovery({ interfaceId: 'mqtt-1', signals: [
      { displayName: 'Speed', suggestedName: '', protocolAddress: 'ns=2;i=5', dataType: 'Int', direction: 'output' },
    ], count: 1 });
    setActiveInterface('mqtt-1');
    await startDiscovery('mqtt-1');
    render(wrap(<BrowseWindow open onClose={() => {}} />));
    expect(await screen.findByText('Only via mapping')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select Speed' }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(getConnectSnapshot().discoveredSignals.some(s => s.selected)).toBe(false);
  });

  it('keeps two containers with the same address apart and binds the selected one with its topic', async () => {
    releaseGate();
    await gatewayWith(mqtt([
      { ...SPARKPLUG_TOPIC, topic: G1, sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'G1' } },
      { ...SPARKPLUG_TOPIC, topic: G2, sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'G2' } },
    ]));
    // Same metric address in both groups: only the topic tells them apart.
    const signal = (topic: string, displayName: string) => ({
      displayName, dataType: 'Float', direction: 'output', browsePath: 'FA-11/-/Length',
      symbolKey: displayName, protocolAddress: 'FA-11/-/Length', topic,
    });
    const { binds } = routeDiscovery({ interfaceId: 'mqtt-1', signals: [signal(G1, 'Length_G1'), signal(G2, 'Length_G2')], count: 2 });

    setActiveInterface('mqtt-1');
    await startDiscovery('mqtt-1');
    render(wrap(<BrowseWindow open onClose={() => {}} />));

    const first = await screen.findByRole('checkbox', { name: `Select Length_G1 (${G1})` });
    const second = screen.getByRole('checkbox', { name: `Select Length_G2 (${G2})` });
    // Both containers appear as their own branch.
    expect(screen.getByText(G1)).toBeTruthy();
    expect(screen.getByText(G2)).toBeTruthy();

    fireEvent.click(first);
    expect((first as HTMLInputElement).checked).toBe(true);
    expect((second as HTMLInputElement).checked).toBe(false);
    expect(getConnectSnapshot().discoveredSignals.filter(s => s.selected).map(s => s.topic)).toEqual([G1]);

    fireEvent.click(screen.getByRole('button', { name: /Add to signals \(1\)/ }));
    await waitFor(() => expect(binds).toHaveLength(1));
    expect(binds[0]).toEqual([expect.objectContaining({ protocolAddress: 'FA-11/-/Length', signalName: 'Length_G1', topic: G1 })]);
  });

  it('binds a signal without a container exactly as before (no topic)', async () => {
    await gatewayWith(mqtt());
    const { binds } = routeDiscovery({ interfaceId: 'mqtt-1', signals: [
      { displayName: 'Temp', dataType: 'Float', direction: 'output', browsePath: 'rv/temp', symbolKey: 'Temp', protocolAddress: 'rv/temp' },
    ], count: 1 });
    setActiveInterface('mqtt-1');
    await startDiscovery('mqtt-1');
    render(wrap(<BrowseWindow open onClose={() => {}} />));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Temp' }));
    fireEvent.click(screen.getByRole('button', { name: /Add to signals \(1\)/ }));
    await waitFor(() => expect(binds).toHaveLength(1));
    expect((binds[0] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('topic');
  });

  it('shows the discovery notes as a hint line', async () => {
    releaseGate();
    await gatewayWith(mqtt([{ ...SPARKPLUG_TOPIC, topic: G1 }]));
    const note = 'No Sparkplug BIRTH received for G1 within 20 s. Enable "Allow rebirth" or reconnect the edge node, then browse again.';
    routeDiscovery({ interfaceId: 'mqtt-1', signals: [], count: 0, notes: [note] });
    setActiveInterface('mqtt-1');
    await startDiscovery('mqtt-1');
    expect(getConnectSnapshot().discoveryNotes).toEqual([note]);
    render(wrap(<BrowseWindow open onClose={() => {}} />));
    expect((await screen.findByRole('note')).textContent).toBe(note);
  });

  it('lets an already bound Sparkplug B metric be bound again at a full signal limit (review P3)', async () => {
    releaseGate();
    // Length_G1 is already bound in the G1 container; the license is full (1 of 1).
    await gatewayWith(mqtt([{
      ...SPARKPLUG_TOPIC, topic: G1, sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'G1' },
      signals: [{ name: 'Length_G1', type: 'PLCOutputFloat', protocolAddress: 'FA-11/-/Length', record: false }],
    }]));
    _setLicenseSnapshotForTests({
      supported: true,
      status: { state: 'LicensedCommunity', gatewayAllowed: true, maxSignals: 1, admittedSignals: 1, effectiveNow: '', overLimitSignals: [] },
    });
    const signal = (displayName: string, address: string) => ({
      displayName, dataType: 'Float', direction: 'output', browsePath: address, symbolKey: address, suggestedName: address, protocolAddress: address, topic: G1,
    });
    const { binds } = routeDiscovery({ interfaceId: 'mqtt-1', signals: [signal('Length_G1', 'FA-11/-/Length'), signal('Width_G1', 'FA-11/-/Width')], count: 2 });
    setActiveInterface('mqtt-1');
    await startDiscovery('mqtt-1');
    render(wrap(<BrowseWindow open onClose={() => {}} />));

    // A NEW metric does not fit: the gate is live.
    fireEvent.click(await screen.findByRole('checkbox', { name: `Select Width_G1 (${G1})` }));
    expect(screen.getByText(/Signal limit: 1 new signals selected/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /Add to signals \(1\)/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: `Select Width_G1 (${G1})` }));

    // The bound one costs no slot — re-binding (e.g. to retype it) stays possible.
    expect(screen.getByText('Already bound as Length_G1')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: `Select Length_G1 (${G1})` }));
    expect(screen.queryByText(/Signal limit:/)).toBeNull();
    const add = screen.getByRole('button', { name: /Add to signals \(1\)/ }) as HTMLButtonElement;
    expect(add.disabled).toBe(false);
    fireEvent.click(add);
    await waitFor(() => expect(binds).toHaveLength(1));
    expect(binds[0]).toEqual([expect.objectContaining({ signalName: 'Length_G1', topic: G1 })]);
  });

  it('says which signal already holds the address when CONNECT answers address-already-bound (review P5)', async () => {
    releaseGate();
    await gatewayWith(mqtt([{ ...SPARKPLUG_TOPIC, topic: G1, sparkplug: { ...SPARKPLUG_TOPIC.sparkplug!, groupId: 'G1' } }]));
    const conflict = {
      error: `address-already-bound: 'FA-11/-/Length' in '${G1}' on 'mqtt-1' is already bound as 'Length'; it cannot also be bound as 'Length_G1'.`,
      code: 'address-already-bound', protocolAddress: 'FA-11/-/Length', topic: G1, signalName: 'Length_G1', existingSignal: 'Length',
    };
    routeDiscovery({ interfaceId: 'mqtt-1', signals: [{
      displayName: 'Length_G1', dataType: 'Float', direction: 'output', browsePath: 'FA-11/-/Length', symbolKey: 'Length_G1', protocolAddress: 'FA-11/-/Length', topic: G1,
    }], count: 1 }, { status: 409, body: conflict });
    setActiveInterface('mqtt-1');
    await startDiscovery('mqtt-1');
    render(wrap(<BrowseWindow open onClose={() => {}} />));
    fireEvent.click(await screen.findByRole('checkbox', { name: `Select Length_G1 (${G1})` }));
    fireEvent.click(screen.getByRole('button', { name: /Add to signals \(1\)/ }));
    expect(await screen.findByText(/^FA-11\/-\/Length is already bound as Length - nothing was added\./)).toBeTruthy();

    expect(humanizeConnectError(conflict.error, conflict)).toBe(
      'FA-11/-/Length is already bound as Length - nothing was added. Deselect it or bind it under that name.');
    // Without the structured fields the copy stays readable.
    expect(humanizeConnectError('address-already-bound', { code: 'address-already-bound' })).toBe(
      'This address is already bound to another signal - nothing was added.');
  });
});

// ── Review P4: browse tree with unique, stable header keys ──────────────────

describe('browseRows — Sparkplug B metric folders (review P4)', () => {
  const metric = (browsePath: string, topic = 'spBv1.0/G/+/+/#'): DiscoveredSignal => ({
    displayName: browsePath, dataType: 'Float', direction: 'output', browsePath, protocolAddress: browsePath, topic,
  });

  it('gives every folder one header with a unique key, for direct and nested metrics mixed', () => {
    const input = [metric('G/N/D/A'), metric('G/N/D/Folder/x'), metric('G/N/D/Z')];
    const rows = browseRows(input);
    const keys = rows.map(r => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.map(r => [r.kind, r.kind === 'header' ? r.label : r.sig.browsePath, r.depth])).toEqual([
      ['header', 'spBv1.0/G/+/+/#', 0],
      ['header', 'G/N/D', 1],
      ['signal', 'G/N/D/A', 2],
      ['signal', 'G/N/D/Z', 2],
      ['header', 'Folder', 2],
      ['signal', 'G/N/D/Folder/x', 3],
    ]);
    // Stable: the order discovery reported the metrics in does not matter.
    expect(browseRows([...input].reverse()).map(r => r.key)).toEqual(keys);
    expect(browseRows([input[1], input[2], input[0]]).map(r => r.key)).toEqual(keys);
  });

  it('keeps the same folder path in two containers apart and leaves signals without a container flat', () => {
    const flat: DiscoveredSignal = { displayName: 'Temp', dataType: 'Float', direction: 'output', browsePath: 'rv/temp', protocolAddress: 'rv/temp' };
    const rows = browseRows([metric('N/D/A', 'spBv1.0/G2/+/+/#'), flat, metric('N/D/A', 'spBv1.0/G1/+/+/#')]);
    const keys = rows.map(r => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows[0]).toMatchObject({ kind: 'signal', depth: 0, key: 'rv/temp' });
    expect(rows.filter(r => r.kind === 'header').map(r => r.label)).toEqual(['spBv1.0/G1/+/+/#', 'N/D', 'spBv1.0/G2/+/+/#', 'N/D']);
  });
});

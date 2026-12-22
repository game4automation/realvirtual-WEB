// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Gateway Performance level in the browser (plan-2359): normalisation, the settings push with its own
 * revision, the `connect.performance.set` command and the interface posting `leadingEdge` to the
 * transport. The gateway side does not exist yet; the wire contract is the one documented in
 * `connect-performance.ts`.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  applyConnectPerformanceFromHealth, applyConnectSettingsPush, connectLeadingEdge, getConnectPerformance,
  normalizeConnectPerformance, resetConnectPerformance,
} from '../src/core/hmi/connect-performance';
import { CONNECT_PERFORMANCE_SET_COMMAND as id, ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import * as connectStore from '../src/core/hmi/connect-store';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import * as writeRuntime from '../src/interfaces/write-reconcile';
import type { TransportInboundMessage, TransportOutboundMessage } from '../src/interfaces/signal-transport-core';
import { INTERFACE_DEFAULTS, type InterfaceSettings } from '../src/interfaces/interface-settings-store';

const snapshotOverride = vi.hoisted(() => ({ state: null as string | null, gatewayUnreachable: false, serverUrl: null as string | null }));
vi.mock('../src/core/hmi/connect-store', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-store')>();
  return {
    ...actual,
    getConnectSnapshot: () => ({ ...actual.getConnectSnapshot(), ...(snapshotOverride.state ? { state: snapshotOverride.state } : {}), ...(snapshotOverride.serverUrl ? { serverUrl: snapshotOverride.serverUrl } : {}), gatewayUnreachable: snapshotOverride.gatewayUnreachable }),
  };
});
vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
ensureConnectCommandsRegistered();
beforeAll(async () => { await commandRegistry.preload([id]); });
beforeEach(() => { resetConnectPerformance(); snapshotOverride.state = null; snapshotOverride.gatewayUnreachable = false; });
afterEach(() => { resetConnectPerformance(); snapshotOverride.state = null; vi.restoreAllMocks(); });

describe('normalizeConnectPerformance', () => {
  it.each([
    ['Low', 'Low', true], ['High', 'High', true], ['high', 'High', true], ['Realtime', 'Realtime', true],
    ['reALtime', 'Realtime', true],
    ['Turbo', 'Low', true], ['', 'Low', true],
    [undefined, 'Low', false], [null, 'Low', false], [3, 'Low', false],
  ])('%j -> %s (supported %s)', (raw, level, supported) => {
    expect(normalizeConnectPerformance(raw)).toEqual({ level, supported });
  });

  it('sends on the leading edge for everything above Low', () => {
    for (const [raw, edge] of [['Low', false], ['High', true], ['Realtime', true], [undefined, false]] as const) {
      applyConnectPerformanceFromHealth(raw);
      expect(connectLeadingEdge()).toBe(edge);
    }
  });
});

describe('settings revision is kept apart and monotonic', () => {
  it('applies a rising revision, so the second of two switches arrives, and drops an old or equal one', () => {
    applyConnectPerformanceFromHealth('Low');
    expect(applyConnectSettingsPush({ settingsRevision: 5, performance: 'High' })).toBe(true);
    expect(getConnectPerformance()).toMatchObject({ level: 'High', settingsRevision: 5 });
    expect(applyConnectSettingsPush({ settingsRevision: 6, performance: 'Low' })).toBe(true);
    expect(getConnectPerformance().level).toBe('Low');
    expect(applyConnectSettingsPush({ settingsRevision: 5, performance: 'High' })).toBe(false);
    expect(applyConnectSettingsPush({ settingsRevision: 6, performance: 'High' })).toBe(false);
    expect(getConnectPerformance()).toMatchObject({ level: 'Low', settingsRevision: 6 });
  });

  it('ignores malformed frames', () => {
    expect(applyConnectSettingsPush({ settingsRevision: 'x', performance: 'High' })).toBe(false);
    expect(applyConnectSettingsPush({ settingsRevision: 1 })).toBe(false);
    expect(applyConnectSettingsPush({ settingsRevision: Number.NaN, performance: 'High' })).toBe(false);
    expect(getConnectPerformance().supported).toBe(false);
  });

  it('a fresh health answer is a new baseline (gateway restart)', () => {
    applyConnectSettingsPush({ settingsRevision: 9, performance: 'High' });
    applyConnectPerformanceFromHealth('High');
    expect(getConnectPerformance().settingsRevision).toBe(-1);
    expect(applyConnectSettingsPush({ settingsRevision: 1, performance: 'Low' })).toBe(true);
  });

  it('does not touch the configuration revision of the config push', () => {
    const before = connectStore.getConnectConfigAppliedRevision();
    applyConnectSettingsPush({ settingsRevision: 3, performance: 'High' });
    expect(connectStore.getConnectConfigAppliedRevision()).toBe(before);
  });

  it('an older gateway without the field is Low and not supported', () => {
    applyConnectPerformanceFromHealth(undefined);
    expect(getConnectPerformance()).toMatchObject({ level: 'Low', supported: false });
    expect(connectLeadingEdge()).toBe(false);
  });
});

describe('connect.performance.set', () => {
  function connected(): void {
    snapshotOverride.state = 'connected';
  }

  it('refuses when the gateway does not report the field', async () => {
    connected();
    applyConnectPerformanceFromHealth(undefined);
    const enabled = commandRegistry.enabled(id, { performance: 'High' }, viewer);
    expect(enabled).not.toBe(true);
    expect((enabled as { reason: string }).reason).toMatch(/does not support performance levels/);
    const refused = await commandRegistry.execute(id, { performance: 'High' }, { origin: 'mcp', viewer });
    expect(refused).toMatchObject({ ok: false, kind: 'disabled', reason: (enabled as { reason: string }).reason });
  });

  it('refuses when not connected and for an invalid level', () => {
    applyConnectPerformanceFromHealth('Low');
    expect((commandRegistry.enabled(id, { performance: 'High' }, viewer) as { reason: string }).reason).toMatch(/Not connected/);
    connected();
    expect((commandRegistry.enabled(id, { performance: 'Turbo' }, viewer) as { reason: string }).reason).toMatch(/must be one of: Low, High, Realtime/);
    expect(commandRegistry.enabled(id, { performance: 'High' }, viewer)).toBe(true);
    expect(commandRegistry.enabled(id, { performance: 'Realtime' }, viewer)).toBe(true);
    // The command has always required wire spelling, for all levels.
    for (const performance of ['low', 'high', 'realtime']) {
      expect(commandRegistry.enabled(id, { performance }, viewer)).not.toBe(true);
    }
  });

  it('is a runtime command: no macro line, not destructive', () => {
    const d = commandRegistry.get(id)!;
    expect(d.macro).toBe(false);
    expect(d.destructive).toBeFalsy();
    expect(d.readOnly).toBe(false);
  });

  it('refuses an unreachable connected gateway for UI and MCP without sending a request', async () => {
    connected(); applyConnectPerformanceFromHealth('High'); snapshotOverride.gatewayUnreachable = true;
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    try {
      for (const origin of ['ui', 'mcp'] as const) {
        expect(await commandRegistry.execute(id, { performance: 'Low' }, { origin, viewer }))
          .toMatchObject({ ok: false, kind: 'disabled', reason: 'Not connected to a CONNECT gateway.' });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['Low', 'High', 'Realtime'])('puts %s to /config/performance and shows it locally', async performance => {
    connected();
    applyConnectPerformanceFromHealth('Low');
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await commandRegistry.execute(id, { performance }, { origin: 'ui', viewer });
      expect(result.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(String(url)).toMatch(/\/config\/performance$/);
      expect(init.method).toBe('PUT');
      expect(JSON.parse(String(init.body))).toEqual({ performance });
      expect(getConnectPerformance().level).toBe(performance);
    } finally { vi.unstubAllGlobals(); }
  });
});

// -- Interface -> transport ------------------------------------------------------------------

class MockPort {
  inbound: TransportInboundMessage[] = [];
  private handler: ((msg: TransportOutboundMessage) => void) | null = null;
  postMessage(msg: TransportInboundMessage): void { this.inbound.push(msg); }
  terminate(): void { /* test double */ }
  onMessage(cb: (msg: TransportOutboundMessage) => void): void { this.handler = cb; }
  emit(msg: TransportOutboundMessage): void { this.handler?.(msg); }
  of<T extends TransportInboundMessage['type']>(type: T): Extract<TransportInboundMessage, { type: T }>[] {
    return this.inbound.filter(m => m.type === type) as Extract<TransportInboundMessage, { type: T }>[];
  }
}
class TestWsInterface extends WebSocketRealtimeInterface {
  protected override writeRuntime = writeRuntime;
  readonly port = new MockPort();
  protected override createPort() { return this.port; }
}
const wsSettings = (): InterfaceSettings => ({ ...INTERFACE_DEFAULTS, activeType: 'websocket-realtime', wsAddress: 'localhost', wsPort: 7000 });
async function connect(iface: TestWsInterface): Promise<void> {
  const doConnect = (iface as unknown as { doConnect(s: InterfaceSettings): Promise<void> }).doConnect.bind(iface);
  const p = doConnect(wsSettings());
  iface.port.emit({ type: 'open' });
  await p;
}

describe('WebSocketRealtimeInterface leadingEdge', () => {
  it('connects bundling (Low) when the gateway is old or Low', async () => {
    applyConnectPerformanceFromHealth(undefined);
    const iface = new TestWsInterface();
    await connect(iface);
    expect(iface.port.of('connect')[0].settings.leadingEdge).toBe(false);
    expect(iface.port.of('settings')).toHaveLength(0);
  });

  it('connects on the leading edge at High', async () => {
    applyConnectPerformanceFromHealth('High');
    const iface = new TestWsInterface();
    await connect(iface);
    expect(iface.port.of('connect')[0].settings.leadingEdge).toBe(true);
  });

  it('posts settings on every change while connected, without reconnecting', async () => {
    applyConnectPerformanceFromHealth('Low');
    const iface = new TestWsInterface();
    await connect(iface);
    applyConnectSettingsPush({ settingsRevision: 1, performance: 'High' });
    applyConnectSettingsPush({ settingsRevision: 2, performance: 'Low' });
    applyConnectSettingsPush({ settingsRevision: 3, performance: 'High' });
    expect(iface.port.of('settings').map(m => m.leadingEdge)).toEqual([true, false, true]);
    expect(iface.port.of('connect')).toHaveLength(1);
    expect(iface.port.of('disconnect')).toHaveLength(0);
  });

  it('does not repost an unchanged edge flag (High -> Realtime) and stops after teardown', async () => {
    applyConnectPerformanceFromHealth('High');
    const iface = new TestWsInterface();
    await connect(iface);
    applyConnectSettingsPush({ settingsRevision: 1, performance: 'Realtime' });
    expect(iface.port.of('settings')).toHaveLength(0);
    (iface as unknown as { teardownPort(): void }).teardownPort();
    applyConnectSettingsPush({ settingsRevision: 2, performance: 'Low' });
    expect(iface.port.of('settings')).toHaveLength(0);
  });
});

describe('gateway-wide performance and the document-lease write door', () => {
  afterEach(async () => {
    const lease = await import('../src/core/hmi/connect-document-lease');
    lease.resetConnectDocumentLease();
    snapshotOverride.serverUrl = null;
    vi.unstubAllGlobals();
  });

  it('sets the performance without a document configuration or lease, while document routes stay refused', async () => {
    const lease = await import('../src/core/hmi/connect-document-lease');
    const { connectRestFetch } = await import('../src/core/hmi/connect-rest');
    const { setGatewayPerformance } = await import('../src/core/hmi/connect-performance-command');
    snapshotOverride.serverUrl = 'http://127.0.0.1:5197';
    // A planner document without its own CONNECT configuration: CONNECT runs another document's ("gateway only").
    lease.configureDocumentLease(true);
    lease.setConnectWebDocument({ projectId: 'p', documentId: 'other' });
    expect(lease.connectMutationRefusal()).toBe(lease.NO_DOCUMENT_CONFIG);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await setGatewayPerformance('High')).toEqual({ kind: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/config\/performance$/);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).has('X-Connect-Lease')).toBe(false);
    await expect(connectRestFetch('http://127.0.0.1:5197/config/interfaces', { method: 'PUT', body: '{}' }))
      .rejects.toMatchObject({ name: 'ConnectConfigWriteRefusedError', message: lease.NO_DOCUMENT_CONFIG });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

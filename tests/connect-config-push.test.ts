// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2024 P1 F2: a `config` push from CONNECT makes this tab reload interfaces and the bridge
 * cache (mirrors + mappings) without a page reload - once per revision, one refresh at a time,
 * with the old answer never overwriting the new one.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  connectToServer,
  getConnectSnapshot,
  setServerUrl,
  getConnectBridges,
  getConnectConfigAppliedRevision,
  getConnectConfigRefreshCount,
  handleConnectConfigPush,
  hasLoadedConnectInterfaces,
  fetchInterfaces,
  _setConfigRetryDelaysForTest,
  _resetConnectStore,
} from '../src/core/hmi/connect-store';
import { installConfigGateway, type FakeConfigGateway } from './helpers/connect-config-gateway';
import { adoptConnectDocumentLease, configureDocumentLease, connectLeaseSocketClosed, connectModelValuesAllowed, getConnectLease, setConnectLeaseTransport,
  transitionConnectDocument } from '../src/core/hmi/connect-document-lease';

let gw: FakeConfigGateway;

const settled = () => vi.waitFor(() => {
  expect(getConnectConfigRefreshCount()).toBeGreaterThan(0);
});

beforeEach(async () => {
  _resetConnectStore();
  vi.restoreAllMocks();
  _setConfigRetryDelaysForTest([5, 5, 5]);
  gw = installConfigGateway();
  await connectToServer();
  expect(getConnectSnapshot().state).toBe('connected');
});
afterEach(() => {
  _setConfigRetryDelaysForTest(null);
  _resetConnectStore();
});

describe('config push -> refreshConfig', () => {
  it('does not start an interface load from a late health response after a gateway switch', async () => {
    const calls = gw.calls['/health'];
    const interfaces = gw.calls['/config/interfaces'];
    const release = gw.holdNext('/health');
    const pending = connectToServer();
    await vi.waitFor(() => expect(gw.calls['/health']).toBe(calls + 1));
    const previous = getConnectSnapshot().serverUrl;
    try {
      setServerUrl('http://localhost:55123');
      release({ status: 'ok' });
      await pending;
      expect(gw.calls['/config/interfaces']).toBe(interfaces);
    } finally { setServerUrl(previous); }
  });

  it('discards an old background refresh even when the response ignores cancellation', async () => {
    const path = '/config/interfaces';
    const calls = gw.calls[path];
    const release = gw.holdNext(path, { abortable: false });
    expect(handleConnectConfigPush({ instance: 'old', revision: 1 })).toBe(true);
    await vi.waitFor(() => expect(gw.calls[path]).toBe(calls + 1));
    configureDocumentLease(true);
    const doc = { projectId: 'p', documentId: 'next' };
    gw.interfaces = [{ id: 'new', type: 'S7', enabled: true, signals: [] }];
    adoptConnectDocumentLease('new-lease', doc, doc);
    release([{ id: 'old', type: 'S7', enabled: true, signals: [] }]);
    await vi.waitFor(() => expect(getConnectSnapshot().interfaces.map(row => row.id)).toEqual(['new']));
    expect(getConnectConfigAppliedRevision()).not.toBe(1);
  });

  it.each(['release', 'socket-close'] as const)('R2 #2: lease -> null on %s starts no config GET', async kind => {
    configureDocumentLease(true);
    const transport = async (request: import('../src/core/hmi/connect-document-lease').LeaseRequest) => ({
      type: 'lease_result' as const, requestId: 'test', ok: true,
      ...(request.type === 'lease_activate' ? { leaseId: 'active-lease', webDocument: request } : {}),
    });
    setConnectLeaseTransport(transport);
    await transitionConnectDocument({ projectId: null, documentId: 'owned' });
    await settled();
    expect(hasLoadedConnectInterfaces()).toBe(true);
    expect(getConnectLease().leaseId).toBe('active-lease');
    const configGets = () => Object.fromEntries(Object.entries(gw.calls).filter(([path]) => path.startsWith('/config')));
    const before = configGets();
    const refreshes = getConnectConfigRefreshCount();

    if (kind === 'release') await transitionConnectDocument(null);
    else connectLeaseSocketClosed(transport);

    expect(getConnectLease().leaseId).toBeNull();
    expect(getConnectSnapshot().leaseId).toBeNull();
    expect(hasLoadedConnectInterfaces()).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(configGets()).toEqual(before);
    expect(getConnectConfigRefreshCount()).toBe(refreshes);
  });

  it.each(['reload', 'switch'] as const)('#5: %s of an owned document reloads unchanged interfaces automatically', async kind => {
    expect(hasLoadedConnectInterfaces()).toBe(true);
    const interfaces = getConnectSnapshot().interfaces;
    expect(interfaces).not.toHaveLength(0);
    configureDocumentLease(true);
    let activations = 0;
    setConnectLeaseTransport(async request => ({ type: 'lease_result', requestId: 'test', ok: true,
      ...(request.type === 'lease_activate' ? { leaseId: `lease-${++activations}`, webDocument: request } : {}) }));
    const document = { projectId: null, documentId: 'first' };
    await transitionConnectDocument(document);
    await vi.waitFor(() => expect(hasLoadedConnectInterfaces()).toBe(true));
    const release = gw.hold('/config/interfaces');
    if (kind === 'reload') await transitionConnectDocument(null);
    await transitionConnectDocument(kind === 'reload' ? document : { ...document, documentId: 'second' });
    expect(connectModelValuesAllowed()).toBe(true); // Gate opens before the configuration GET.
    expect(hasLoadedConnectInterfaces()).toBe(false);
    release();
    // No file sync, config push or explicit fetchInterfaces() is needed for unchanged config.
    await vi.waitFor(() => expect(hasLoadedConnectInterfaces()).toBe(true));
    expect(getConnectSnapshot().interfaces).toEqual(interfaces);
    expect(activations).toBe(2);
  });

  it('#2: a lease reload retries automatically after a transient error without a config push', async () => {
    configureDocumentLease(true);
    setConnectLeaseTransport(async request => ({ type: 'lease_result', requestId: 'test', ok: true,
      leaseId: 'retry-lease', webDocument: request.type === 'lease_activate' ? request : null }));
    const release = gw.holdNext('/config/interfaces');
    await transitionConnectDocument({ projectId: null, documentId: 'first' });
    expect(hasLoadedConnectInterfaces()).toBe(false);
    gw.fail('/config/interfaces', 503, 1);
    release();
    await vi.waitFor(() => {
      expect(hasLoadedConnectInterfaces()).toBe(true);
      expect(getConnectSnapshot().interfaces.map(iface => iface.id)).toEqual(['i1']);
    }, { timeout: 1000 });
    expect(gw.calls['/config/interfaces']).toBe(3); // Boot + failed lease GET + retry.
  });

  it('#5: an automatically applied empty lease snapshot counts as loaded', async () => {
    // Preserve the original #5 empty-snapshot assertion, now via the automatic lease reload.
    configureDocumentLease(true);
    setConnectLeaseTransport(async request => ({ type: 'lease_result', requestId: 'test', ok: true,
      leaseId: 'empty-lease', webDocument: request.type === 'lease_activate' ? request : null }));
    const release = gw.holdNext('/config/interfaces');
    await transitionConnectDocument({ projectId: null, documentId: 'empty' });
    expect(hasLoadedConnectInterfaces()).toBe(false);
    release([]);
    await vi.waitFor(() => expect(hasLoadedConnectInterfaces()).toBe(true));
    expect(getConnectSnapshot().interfaces).toEqual([]);
  });

  it('#8: a pending or failed routine GET preserves the last applied provider snapshot', async () => {
    const interfaces = getConnectSnapshot().interfaces;
    const release = gw.holdNext('/config/interfaces');
    const loading = fetchInterfaces();
    expect(hasLoadedConnectInterfaces()).toBe(true);
    expect(getConnectSnapshot().interfaces).toEqual(interfaces);
    gw.fail('/config/interfaces', 503, 1);
    release(); await loading;
    expect(hasLoadedConnectInterfaces()).toBe(true);
    expect(getConnectSnapshot().interfaces).toEqual(interfaces);
  });

  it('#5: invalidates provider readiness while a new configuration revision is loading', async () => {
    const release = gw.holdNext('/config/interfaces');
    expect(hasLoadedConnectInterfaces()).toBe(true);
    handleConnectConfigPush({ instance: 'g1', revision: 1 });
    expect(hasLoadedConnectInterfaces()).toBe(false);
    release(); await settled();
    expect(hasLoadedConnectInterfaces()).toBe(true);
  });

  it('reloads once on a push and refreshes interfaces, mappings and mirrors', async () => {
    gw.interfaces = [{ id: 'i1', type: 'S7', enabled: true, signals: [] }, { id: 'i2', type: 'Mqtt', enabled: true, signals: [] }];
    gw.mappings = [{ enabled: true, sourceSignal: 'A', destSignal: 'B' }];
    gw.mirrors = [{ id: 'm1', enabled: true }];
    const before = gw.calls['/config/interfaces'];

    expect(handleConnectConfigPush({ instance: 'g1', revision: 1 })).toBe(true);
    await settled();

    expect(gw.calls['/config/interfaces']).toBe(before + 1);
    expect(getConnectSnapshot().interfaces.map((i) => i.id)).toEqual(['i1', 'i2']);
    expect(getConnectBridges().mappings).toHaveLength(1);
    expect(getConnectBridges().mirrors).toHaveLength(1);
    expect(getConnectConfigAppliedRevision()).toBe(1);
  });

  it('ignores the same revision of a known instance', async () => {
    handleConnectConfigPush({ instance: 'g1', revision: 3 });
    await settled();
    const calls = gw.calls['/config/interfaces'];

    expect(handleConnectConfigPush({ instance: 'g1', revision: 3 })).toBe(false);
    expect(handleConnectConfigPush({ instance: 'g1', revision: 2 })).toBe(false);
    await new Promise((r) => setTimeout(r, 30));

    expect(gw.calls['/config/interfaces']).toBe(calls);
  });

  it('a new instance reloads even with a lower revision', async () => {
    handleConnectConfigPush({ instance: 'g1', revision: 9 });
    await settled();
    const count = getConnectConfigRefreshCount();

    expect(handleConnectConfigPush({ instance: 'g2', revision: 1 })).toBe(true);
    await vi.waitFor(() => expect(getConnectConfigRefreshCount()).toBe(count + 1));
    expect(getConnectConfigAppliedRevision()).toBe(1);
  });

  it('overlapping pushes are serialised into one follow-up; the old answer never overwrites the new', async () => {
    const release = gw.hold('/config/interfaces');
    gw.interfaces = [{ id: 'old', type: 'S7', enabled: true, signals: [] }];
    const start = gw.calls['/config/interfaces'];
    handleConnectConfigPush({ instance: 'g1', revision: 1 });
    await vi.waitFor(() => expect(gw.calls['/config/interfaces']).toBe(start + 1));

    // two more pushes while the first load is still in flight
    handleConnectConfigPush({ instance: 'g1', revision: 2 });
    handleConnectConfigPush({ instance: 'g1', revision: 3 });
    expect(gw.calls['/config/interfaces']).toBe(start + 1); // still serialised: no second request

    gw.interfaces = [{ id: 'new', type: 'S7', enabled: true, signals: [] }];
    release();
    await vi.waitFor(() => expect(getConnectConfigAppliedRevision()).toBe(3));

    expect(gw.calls['/config/interfaces']).toBe(start + 2); // exactly one follow-up for two pushes
    expect(getConnectSnapshot().interfaces.map((i) => i.id)).toEqual(['new']);
  });

  it('an HTTP error retries, keeps the revision open and applies after success', async () => {
    gw.fail('/config/interfaces', 500, 2);
    gw.interfaces = [{ id: 'after', type: 'S7', enabled: true, signals: [] }];

    handleConnectConfigPush({ instance: 'g1', revision: 4 });
    await vi.waitFor(() => expect(gw.calls['/config/interfaces']).toBeGreaterThanOrEqual(2));
    expect(getConnectConfigAppliedRevision()).toBe(-1);

    await vi.waitFor(() => expect(getConnectConfigAppliedRevision()).toBe(4));
    expect(getConnectSnapshot().interfaces.map((i) => i.id)).toEqual(['after']);
  });

  it('ignores unknown or malformed frames', () => {
    expect(handleConnectConfigPush({})).toBe(false);
    expect(handleConnectConfigPush({ instance: 5, revision: 1 })).toBe(false);
    expect(handleConnectConfigPush({ instance: 'g', revision: Number.NaN })).toBe(false);
  });
});

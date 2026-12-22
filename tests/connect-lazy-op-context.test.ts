// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _commitBridges,
  _connectState,
  _markInterfacesWritten,
  _resetConnectStore,
  _store,
  parseInterfaceStatusRow,
  getConnectSnapshot,
  setServerUrl,
  withOpContext,
} from '../src/core/hmi/connect-state';
import {
  adoptConnectDocumentLease,
  blockConnectDocumentValues,
  configureDocumentLease,
} from '../src/core/hmi/connect-document-lease';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

beforeEach(() => {
  _resetConnectStore();
  setServerUrl('http://gateway-a:5100');
  configureDocumentLease(true);
  adoptConnectDocumentLease('lease-a', { projectId: 'p', documentId: 'a' }, null);
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => new Response(
    String(url).endsWith('/config/interfaces') ? '[]' : '{}',
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )));
});
afterEach(() => {
  setActiveEditTarget(null);
  _resetConnectStore();
  vi.unstubAllGlobals();
});

/** The loader stays pending while the destination changes; the real REST door must stay shut. */
function pendingWrite() {
  const gate = deferred<void>();
  const operation = withOpContext(async () => {
    await gate.promise;
    return import('../src/core/hmi/connect-signal-ops');
  }, ops => ops.setAllowWebToPlc('plc', '7', true));
  const finish = () => gate.resolve();
  return { operation, finish };
}

describe('CONNECT lazy operation context (plan-2364 Gate R1 #3)', () => {
  it.each([
    ['document switch', () => adoptConnectDocumentLease('lease-b', { projectId: 'p', documentId: 'b' }, null)],
    ['gateway switch', () => setServerUrl('http://gateway-b:5100')],
    ['gateway switch away and back', () => { setServerUrl('http://gateway-b:5100'); setServerUrl('http://gateway-a:5100'); }],
    ['lease loss', () => blockConnectDocumentValues()],
    ['legacy config change without revision headers', () => _markInterfacesWritten()],
    ['status revision change', () => _store.set({ interfaceStatus: {
      plc: parseInterfaceStatusRow({ id: 'plc', status: 'connected', configRevision: '8' }),
    } })],
    ['revision change', () => { _connectState._interfacesRevision = { instance: 'gateway-a', revision: 8 }; }],
    ['bridge revision change', () => { _commitBridges(++_connectState._configSeq,
      { mirrors: [], mappings: [], supported: true }, { instance: 'gateway-a', revision: 8 }); }],
    ['edit target switch', () => setActiveEditTarget({ ...getActiveEditTarget(), documentKey: {} })],
  ] as const)('%s during import issues no write and reports a visible error', async (_label, change) => {
    const { operation, finish } = pendingWrite();
    change();
    const rejected = expect(operation).rejects.toThrow(/changed while loading/);
    finish();
    await rejected;
    expect(fetch).not.toHaveBeenCalled();
    expect(getConnectSnapshot().errorMessage).toContain('changed while loading');
  });

  it('an unchanged context writes to the captured gateway with its lease', async () => {
    const { operation, finish } = pendingWrite();
    finish();
    expect(await operation).toEqual({ kind: 'ok' });
    const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(writes).toHaveLength(1);
    const [url, init] = writes[0];
    expect(url).toBe('http://gateway-a:5100/config/interfaces/plc/allow-web-to-plc');
    expect(new Headers(init?.headers).get('X-Connect-Lease')).toBe('lease-a');
  });
});

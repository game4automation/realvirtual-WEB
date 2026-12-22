// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { _friendlyError, canSilentlyProbeGateway, classifyGatewayProbeFailure, connectToServer, fetchGatewayHealth } from '../src/core/hmi/connect-config-ops';
import { gatewayNetworkPermission, isGatewayLoopback, type GatewayPermissions } from '../src/core/hmi/connect-network-permission';
import { _resetConnectStore, getConnectSnapshot, disconnectFromServer, isLoopbackHostname, deriveDefaultGatewayUrl } from '../src/core/hmi/connect-state';

const serverUrl = 'http://localhost:5100';
const pageOrigin = 'https://viewer.example.com';
const opaque = { type: 'opaque' } as Response;
const failure = () => new TypeError('Failed to fetch');
const permission = (state: PermissionState) => ({ query: vi.fn(async () => ({ state })) });

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); _resetConnectStore(); });

describe('target network permission names', () => {
  it('shares the full loopback definition with gateway URL derivation', () => {
    expect(isGatewayLoopback).toBe(isLoopbackHostname);
    for (const hostname of ['localhost', '127.0.0.1', '127.42.0.2', '127.255.255.255', '[::1]', '::1']) {
      expect(isLoopbackHostname(hostname)).toBe(true);
      const origin = `http://${hostname === '::1' ? '[::1]' : hostname}:5100`;
      expect(deriveDefaultGatewayUrl({ protocol: 'http:', hostname, origin }, false)).toBe(origin);
    }
    expect(isLoopbackHostname('127.gateway.example.com')).toBe(false);
  });
  it.each([
    ['http://localhost:5100', 'loopback-network'], ['http://127.12.34.56:5100', 'loopback-network'],
    ['http://[::1]:5100', 'loopback-network'], ['http://192.168.1.5:5100', 'local-network'],
    ['http://127.gateway.example.com:5100', 'local-network'],
  ])('queries only the applicable split name for %s', async (url, name) => {
    const permissions = permission('granted');
    expect(await gatewayNetworkPermission(url, permissions)).toBe('granted');
    expect(permissions.query.mock.calls).toEqual([[{ name }]]);
  });

  it.each(['granted', 'prompt', 'denied'] as const)('falls back to legacy after an unknown split name: %s', async state => {
    const query = vi.fn<GatewayPermissions['query']>()
      .mockRejectedValueOnce(new TypeError('Unknown permission name'))
      .mockResolvedValueOnce({ state });
    expect(await gatewayNetworkPermission(serverUrl, { query })).toBe(state);
    expect(query.mock.calls).toEqual([[{ name: 'loopback-network' }], [{ name: 'local-network-access' }]]);
  });

  it('treats all names unknown and missing API as unknown, never denied', async () => {
    const query = vi.fn<GatewayPermissions['query']>().mockRejectedValue(new TypeError('Unknown name'));
    expect(await gatewayNetworkPermission(serverUrl, { query })).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
    expect(await gatewayNetworkPermission(serverUrl, undefined)).toBeUndefined();
  });

  it('falls back from the local-network split name for a LAN target', async () => {
    const query = vi.fn<GatewayPermissions['query']>()
      .mockRejectedValueOnce(new TypeError('Unknown name')).mockResolvedValueOnce({ state: 'denied' });
    expect(await gatewayNetworkPermission('http://192.168.1.5:5100', { query })).toBe('denied');
    expect(query.mock.calls).toEqual([[{ name: 'local-network' }], [{ name: 'local-network-access' }]]);
  });

  it('does not interpret another query error as denied or an unknown name', async () => {
    const query = vi.fn<GatewayPermissions['query']>().mockRejectedValue(new Error('Unavailable'));
    expect(await gatewayNetworkPermission(serverUrl, { query })).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('failed /health classification', () => {
  it.each(['prompt', 'denied', 'granted'] as const)('ignores %s network permission for public targets and sends exactly one second probe', async state => {
    const permissions = permission(state);
    const remote = 'https://connect.example.com';
    for (const answers of [true, false]) {
      const fetch = vi.fn<typeof globalThis.fetch>();
      if (answers) fetch.mockResolvedValue(opaque);
      else fetch.mockRejectedValue(failure());
      expect(await classifyGatewayProbeFailure(failure(), remote, { pageOrigin, permissions, fetch }))
        .toBe(answers ? 'refused-origin' : 'unreachable');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]).toEqual([`${remote}/health`, {
        mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: expect.any(AbortSignal),
      }]);
    }
    expect(permissions.query).not.toHaveBeenCalled();
  });

  it('keeps a public target second-probe abort as timeout without querying permissions', async () => {
    const permissions = permission('prompt');
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new DOMException('Aborted', 'AbortError'));
    expect(await classifyGatewayProbeFailure(failure(), 'https://connect.example.com', { pageOrigin, permissions, fetch })).toBe('timeout');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(permissions.query).not.toHaveBeenCalled();
  });
  it('queries granted permission before one anonymous opaque probe', async () => {
    const order: string[] = [];
    const permissions = { query: vi.fn(async () => { order.push('permission'); return { state: 'granted' as const }; }) };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { order.push('fetch'); return opaque; });
    expect(await classifyGatewayProbeFailure(failure(), serverUrl, { pageOrigin, permissions, fetch })).toBe('refused-origin');
    expect(order).toEqual(['permission', 'fetch']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]).toEqual([`${serverUrl}/health`, {
      mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: expect.any(AbortSignal),
    }]);
    expect(fetch.mock.calls[0][1]).not.toHaveProperty('headers');
  });

  it.each(['http://localhost:5100', 'http://10.0.0.5:5100'])('a denied applicable permission blocks %s without a second request', async url => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await classifyGatewayProbeFailure(failure(), url, { pageOrigin, permissions: permission('denied'), fetch })).toBe('lna-blocked');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['granted'] as const)('a rejected no-cors probe with %s permission is unreachable', async state => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(failure());
    expect(await classifyGatewayProbeFailure(failure(), serverUrl, { pageOrigin, permissions: permission(state), fetch })).toBe('unreachable');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('unknown names still permit the opaque proof', async () => {
    const permissions = { query: vi.fn<GatewayPermissions['query']>().mockRejectedValue(new TypeError('Unknown name')) };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(opaque);
    expect(await classifyGatewayProbeFailure(failure(), serverUrl, { pageOrigin, permissions, fetch })).toBe('refused-origin');
  });

  it('a prompt permission is undecided and sends no second probe', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await classifyGatewayProbeFailure(failure(), serverUrl, { pageOrigin, permissions: permission('prompt'), fetch })).toBe('lna-undecided');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a missing permissions API still sends the anonymous probe', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(opaque);
    expect(await classifyGatewayProbeFailure(failure(), serverUrl, { pageOrigin, permissions: null, fetch })).toBe('refused-origin');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['denied', 'lna-blocked'], ['granted', 'refused-origin'], ['prompt', 'lna-undecided'],
  ] as const)('re-reads permission after the first fetch changes prompt to %s', async (next, expected) => {
    let state: PermissionState = 'prompt';
    const order: string[] = [];
    const permissions = { query: vi.fn(async () => { order.push('permission'); return { state }; }) };
    expect(await gatewayNetworkPermission(serverUrl, permissions)).toBe('prompt');
    order.length = 0;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      order.push(init?.mode ?? 'cors');
      if (init?.mode === 'no-cors') return opaque;
      state = next;
      throw failure();
    });
    await expect(fetchGatewayHealth(serverUrl, { pageOrigin, permissions })).rejects.toMatchObject({ errorKind: expected });
    expect(permissions.query).toHaveBeenCalledTimes(2);
    expect(order).toEqual(next === 'granted' ? ['cors', 'permission', 'no-cors'] : ['cors', 'permission']);
    expect(fetch).toHaveBeenCalledTimes(next === 'granted' ? 2 : 1);
  });

  it.each(['http://localhost:5173', 'http://127.42.0.2:5173', 'http://[::1]:5173', pageOrigin])('skips diagnosis for loopback or same-origin page %s', async origin => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const permissions = permission('denied');
    const target = origin === pageOrigin ? pageOrigin : serverUrl;
    expect(await classifyGatewayProbeFailure(failure(), target, { pageOrigin: origin, permissions, fetch })).toBe('unreachable');
    expect(fetch).not.toHaveBeenCalled();
    expect(permissions.query).not.toHaveBeenCalled();
  });

  it.each([new Error('HTTP 403'), new Error('Connection refused')])('never diagnoses an ordinary non-TypeError', async error => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const permissions = permission('denied');
    expect(await classifyGatewayProbeFailure(error, serverUrl, { pageOrigin, permissions, fetch })).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(permissions.query).not.toHaveBeenCalled();
  });

  it.each([new Error('Failed to fetch'), new Error('NetworkError'), 'Load failed'])('preserves existing network message classification without another probe', async error => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const permissions = permission('denied');
    expect(await classifyGatewayProbeFailure(error, serverUrl, { pageOrigin, permissions, fetch })).toBe('unreachable');
    expect(fetch).not.toHaveBeenCalled();
    expect(permissions.query).not.toHaveBeenCalled();
  });

  it('keeps an initial timeout and sends no second request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const permissions = permission('denied');
    expect(await classifyGatewayProbeFailure(new DOMException('Aborted', 'AbortError'), serverUrl, { pageOrigin, permissions, fetch })).toBe('timeout');
    expect(fetch).not.toHaveBeenCalled();
    expect(permissions.query).not.toHaveBeenCalled();
  });

  it('aborts the anonymous probe on its own timeout', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const result = classifyGatewayProbeFailure(failure(), serverUrl, { pageOrigin, permissions: permission('granted'), fetch, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe('timeout');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends the second probe only after the normal health fetch fails, once per attempt', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      calls.push(init?.mode ?? 'cors');
      if (init?.mode === 'no-cors') return opaque;
      throw failure();
    });
    const options = { pageOrigin, permissions: permission('granted') };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(fetchGatewayHealth(serverUrl, options)).rejects.toMatchObject({ errorKind: 'refused-origin' });
    }
    expect(calls).toEqual(['cors', 'no-cors', 'cors', 'no-cors']);
  });

  it('does not query permissions or send a diagnostic probe after successful health or an HTTP error', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    const permissions = permission('denied');
    expect(await fetchGatewayHealth(serverUrl, { pageOrigin, permissions })).toMatchObject({ status: 'ok' });
    fetch.mockResolvedValue(new Response('', { status: 403 }));
    await expect(fetchGatewayHealth(serverUrl, { pageOrigin, permissions })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(permissions.query).not.toHaveBeenCalled();
  });
});

describe('silent probing and operator messages', () => {
  it('logs the original network error name and message before showing the friendly text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const original = new TypeError('Failed to fetch: original browser diagnostic');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(original);
    await connectToServer();
    expect(warn).toHaveBeenCalledWith('[connect-store] gateway request failed:', 'TypeError', original.message);
    expect(getConnectSnapshot().errorMessage).toBe(_friendlyError(original, getConnectSnapshot().serverUrl, 'unreachable'));
    expect(getConnectSnapshot().errorKind).toBe('unreachable');
  });

  it.each([
    [new TypeError('Failed to fetch'), 'unreachable'],
    [new DOMException('Aborted', 'AbortError'), 'timeout'],
    [new Error('Bad configuration'), undefined],
  ] as const)('carries the health diagnosis in connect state and clears it on disconnect', async (error, kind) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(error);
    await connectToServer();
    expect(getConnectSnapshot()).toMatchObject({ state: 'error', errorKind: kind });
    disconnectFromServer();
    expect(getConnectSnapshot().errorKind).toBeUndefined();
  });

  it.each(['prompt', 'denied', 'granted'] as const)('allows silent probing only for a granted known permission: %s', async state => {
    expect(await canSilentlyProbeGateway(serverUrl, pageOrigin, permission(state))).toBe(state === 'granted');
  });

  it('keeps silent fast paths and allows browsers without known permission names', async () => {
    const permissions = permission('denied');
    for (const [target, origin] of [[serverUrl, 'http://localhost:5173'], [pageOrigin, pageOrigin], ['https://gateway.example.com', pageOrigin]]) {
      expect(await canSilentlyProbeGateway(target, origin, permissions)).toBe(true);
    }
    expect(permissions.query).not.toHaveBeenCalled();
    const query = vi.fn<GatewayPermissions['query']>().mockRejectedValue(new TypeError('Unknown name'));
    expect(await canSilentlyProbeGateway(serverUrl, pageOrigin, { query })).toBe(true);
  });

  it('keeps existing unreachable and timeout wording and defaults classification to undefined', () => {
    expect(_friendlyError(failure(), serverUrl)).toBe(`No gateway answered at ${serverUrl}. Start realvirtual CONNECT on that machine, then connect again.`);
    expect(_friendlyError(new DOMException('', 'AbortError'), serverUrl)).toBe(`No gateway answered at ${serverUrl} within 5 s. Start realvirtual CONNECT on that machine, then connect again.`);
    expect(_friendlyError(failure(), serverUrl, 'refused-origin', pageOrigin)).toBe(`realvirtual CONNECT is running at ${serverUrl} but does not accept this page. On that machine open the CONNECT tray, Details > Allowed origins > Add origin, and enter ${pageOrigin}. Then connect again.`);
    expect(_friendlyError(failure(), serverUrl, 'lna-blocked')).toBe(`The browser blocks this page from reaching ${serverUrl} (local network access). Allow local network access for this site in the browser's site settings, or ask your administrator to allow it by policy, then connect again.`);
    expect(_friendlyError(failure(), serverUrl, 'lna-undecided')).toBe(`No gateway answered at ${serverUrl}. Either realvirtual CONNECT is not running on that machine, or the browser did not let this page reach the local network. If the browser asks to access devices or apps on your local network, choose Allow, then connect again. If no question appears, allow local network access for this site in the browser's site settings or ask your administrator.`);
    expect(getConnectSnapshot().errorKind).toBeUndefined();
    disconnectFromServer();
    expect(getConnectSnapshot().errorKind).toBeUndefined();
  });
});

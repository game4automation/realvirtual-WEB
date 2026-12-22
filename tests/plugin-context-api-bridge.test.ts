// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { __resetHistorianStore, historianStore } from '../src/core/hmi/historian-store';
import { setServerUrl } from '../src/core/hmi/connect-store';
import { loadInterfaceSettings, saveInterfaceSettings } from '../src/interfaces/interface-settings-store';

beforeEach(() => {
  localStorage.clear();
  __resetHistorianStore();
  setServerUrl('http://connect.test:5100/');
});
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

describe('PluginContext.apiBridge', () => {
  const bridge = () => new PluginContextImpl({} as RVViewer).apiBridge('condition monitor');

  it('encodes the interface id, preserves query/options and uses the authenticated transport', async () => {
    saveInterfaceSettings({ ...loadInterfaceSettings(), wsAuthToken: 'test-key' });
    const response = new Response(new Uint8Array([0, 255, 1]));
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const controller = new AbortController();
    const result = await bridge().fetch('/machines/report?format=raw', {
      signal: controller.signal, headers: { Accept: 'application/octet-stream' },
    });
    expect(result).toBe(response);
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([0, 255, 1]));
    expect(fetch.mock.calls[0][0]).toBe('http://connect.test:5100/api-bridge/condition%20monitor/machines/report?format=raw');
    const init = fetch.mock.calls[0][1]!;
    expect(init.signal).toBe(controller.signal);
    expect(new Headers(init.headers).get('X-API-Key')).toBe('test-key');
    expect(new Headers(init.headers).get('Accept')).toBe('application/octet-stream');
  });

  it('resolves the CONNECT base on each request and shares the explicit historian override', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
    const api = bridge();
    setServerUrl('https://other.test/connect/');
    await api.json('/first');
    expect(fetch.mock.calls[0][0]).toBe('https://other.test/connect/api-bridge/condition%20monitor/first');
    historianStore.setUrl('https://override.test/gateway/history/');
    await api.json('/second');
    expect(fetch.mock.calls[1][0]).toBe('https://override.test/gateway/api-bridge/condition%20monitor/second');
    await historianStore.refreshSignals();
    expect(fetch.mock.calls[2][0]).toBe('https://override.test/gateway/history/signals');
  });

  it('rejects paths without a leading slash before sending a request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const path of ['', 'machines', 'https://other.test/machines']) {
      await expect(bridge().fetch(path)).rejects.toThrow('path must start with');
      await expect(bridge().json(path)).rejects.toThrow('path must start with');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    '/../../config', '/%2e%2e/%2e%2e/config', '/machines/./42', '/machines/.%2E/x', '/machines//42',
    '/machines\\42', '/machines%2f..%2fconfig', '/machines%5C42', '//other.test/machines',
  ])('rejects the unsafe path %s before sending a request', async (path) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await expect(bridge().fetch(path)).rejects.toThrow('path is invalid');
    await expect(bridge().json(path)).rejects.toThrow('path is invalid');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps dots inside names and encoded characters in the query', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
    await bridge().json('/machines/v1.2/..data?from=..%2F..&path=a//b');
    expect(fetch.mock.calls[0][0])
      .toBe('http://connect.test:5100/api-bridge/condition%20monitor/machines/v1.2/..data?from=..%2F..&path=a//b');
  });

  it.each(['POST', 'put', 'DELETE'])('allows only GET (rejects method %s before sending)', async (method) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
    await expect(bridge().fetch('/machines', { method })).rejects.toThrow('only supports GET');
    expect(fetch).not.toHaveBeenCalled();
    await bridge().fetch('/machines', { method: 'get' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('decodes JSON responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"level":2}'));
    expect(await bridge().json<{ level: number }>('/status')).toEqual({ level: 2 });
  });

  it.each(['error', 'message'])('includes HTTP status and the CONNECT %s in failures', async (field) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ [field]: 'Interface unavailable' }), { status: 503 },
    ));
    await expect(bridge().fetch('/status')).rejects.toThrow('HTTP 503: Interface unavailable');
    await expect(bridge().json('/status')).rejects.toThrow('HTTP 503: Interface unavailable');
  });

  it('keeps status information for non-JSON failures and propagates cancellation/network errors', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unavailable', {
      status: 502, statusText: 'Bad Gateway',
    }));
    await expect(bridge().fetch('/status')).rejects.toThrow('502');
    const aborted = new DOMException('Aborted', 'AbortError');
    fetch.mockRejectedValueOnce(aborted);
    await expect(bridge().fetch('/status')).rejects.toBe(aborted);
    const network = new TypeError('Network unavailable');
    fetch.mockRejectedValueOnce(network);
    await expect(bridge().fetch('/status')).rejects.toBe(network);
  });
});

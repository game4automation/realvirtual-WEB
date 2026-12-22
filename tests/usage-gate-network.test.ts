// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import { setAppConfig, getAppConfig } from '../src/core/rv-app-config';
import { fetchUnseenNews } from '../src/core/news-store';
import { probeDevTestApi, __resetDevTestApiProbe } from '../src/core/rv-dev-api';
import { SoundSystemPlugin } from '../src/plugins/sound-system-plugin';
import { connectRestFetch } from '../src/core/hmi/connect-rest';

const config = getAppConfig();
const href = location.href;
function lock(): void {
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
  reserveUsageGate();
}
afterEach(() => {
  settleUsageGate();
  setAppConfig(config);
  __resetDevTestApiProbe();
  history.replaceState(null, '', href);
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  vi.restoreAllMocks();
});

describe('deferred network (plan-2299)', () => {
  it('gate clicks cannot activate the page-wide sound gesture listener', async () => {
    const plugin = new SoundSystemPlugin();
    const prefetch = vi.spyOn(plugin, 'prefetch');
    lock();
    await plugin.activateFromGesture();
    expect(prefetch).not.toHaveBeenCalled();
    expect(plugin.engine).toBeNull();
  });
  it('defers the Settings capability probe even if that panel mounts while locked', async () => {
    __resetDevTestApiProbe();
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ files: [] }), {
      headers: { 'content-type': 'application/json' },
    }));
    lock();
    const probe = probeDevTestApi();
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
    settleUsageGate();
    await probe;
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('does not fetch configured WEB news while locked', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));
    setAppConfig({ ...config, news: { enabled: true, apiUrl: 'https://news.example.invalid/feed' } });
    lock();
    const news = fetchUnseenNews();
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
    settleUsageGate();
    await news;
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('holds CONNECT REST and honors a lifecycle abort before starting transport', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    lock();
    const controller = new AbortController();
    const response = connectRestFetch('https://gateway.example.invalid/status', { signal: controller.signal });
    const rejected = expect(response).rejects.toThrow();
    controller.abort();
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
    settleUsageGate();
    await rejected;
    expect(request).not.toHaveBeenCalled();
  });
});

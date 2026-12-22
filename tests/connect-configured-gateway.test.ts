// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  resolveConfiguredGatewayUrl,
  applyConfiguredGatewayUrl,
} from '../src/core/hmi/connect-configured-gateway';
import { getConnectSnapshot, setServerUrl } from '../src/core/hmi/connect-store';
import { _store } from '../src/core/hmi/connect-state';
import { buildConnectWsSettings } from '../src/plugins/connect-plugin';

/**
 * A deployment whose web server (IIS) serves the viewer and forwards `/connect/` to ONE shared
 * CONNECT names that gateway in `settings.json` (`connectUrl`). Every browser then uses it without
 * typing an address, a URL typed in the CONNECT panel still wins, and the live-signal socket keeps
 * the proxy path (`wss://host/connect/ws`).
 */
describe('settings.json connectUrl (shared gateway behind a reverse proxy)', () => {
  const LS_KEY_URL = 'rv-connect-url';
  let savedUrl: string;

  beforeEach(() => {
    savedUrl = getConnectSnapshot().serverUrl;
    localStorage.removeItem(LS_KEY_URL);
  });
  afterEach(() => {
    localStorage.removeItem(LS_KEY_URL);
    _store.set({ serverUrl: savedUrl });
  });

  it('resolves relative and absolute values against the page and drops the trailing slash', () => {
    const page = 'https://hmi.contoso.example/index.html?doc=x';
    expect(resolveConfiguredGatewayUrl('connect/', page)).toBe('https://hmi.contoso.example/connect');
    expect(resolveConfiguredGatewayUrl('/connect', page)).toBe('https://hmi.contoso.example/connect');
    expect(resolveConfiguredGatewayUrl('https://gw.example:5100/', page)).toBe('https://gw.example:5100');
    expect(resolveConfiguredGatewayUrl('https://hmi.contoso.example/connect/?a=1#b', page))
      .toBe('https://hmi.contoso.example/connect');
  });

  it('ignores empty, non-string and non-http values', () => {
    const page = 'https://hmi.contoso.example/';
    expect(resolveConfiguredGatewayUrl(undefined, page)).toBeNull();
    expect(resolveConfiguredGatewayUrl('', page)).toBeNull();
    expect(resolveConfiguredGatewayUrl('   ', page)).toBeNull();
    expect(resolveConfiguredGatewayUrl(42, page)).toBeNull();
    expect(resolveConfiguredGatewayUrl('ftp://x/connect', page)).toBeNull();
  });

  it('applies the configured gateway without storing it and marks it as configured', () => {
    expect(applyConfiguredGatewayUrl('connect/')).toBe(true);
    const expected = new URL('connect', window.location.href).href.replace(/\/+$/, '');
    expect(getConnectSnapshot().serverUrl).toBe(expected);
    expect(localStorage.getItem(LS_KEY_URL)).toBeNull();
    expect(new URL(getConnectSnapshot().serverUrl).origin).toBe(window.location.origin);
  });

  it('leaves a gateway URL the user typed in the CONNECT panel alone', () => {
    setServerUrl('http://10.0.0.7:5100');
    expect(applyConfiguredGatewayUrl('connect/')).toBe(false);
    expect(getConnectSnapshot().serverUrl).toBe('http://10.0.0.7:5100');
  });

  it('a missing connectUrl changes nothing', () => {
    const before = getConnectSnapshot().serverUrl;
    expect(applyConfiguredGatewayUrl(undefined)).toBe(false);
    expect(getConnectSnapshot().serverUrl).toBe(before);
  });

  it('keeps the reverse-proxy path for the live-signal socket', () => {
    const proxied = buildConnectWsSettings('https://hmi.contoso.example/connect');
    expect(proxied.wsAddress).toBe('hmi.contoso.example');
    expect(proxied.wsPort).toBe(443);
    expect(proxied.wsUseSSL).toBe(true);
    expect(proxied.wsPath).toBe('/connect/ws');

    const direct = buildConnectWsSettings('http://127.0.0.1:5100');
    expect(direct.wsPort).toBe(5100);
    expect(direct.wsUseSSL).toBe(false);
    expect(direct.wsPath).toBe('/ws');

    expect(buildConnectWsSettings('http://127.0.0.1:5100/').wsPath).toBe('/ws');
  });
});

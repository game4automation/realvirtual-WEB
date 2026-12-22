// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Own page: force the History API failure on the singleton's first parse.
import { expect, it, vi } from 'vitest';
import { bytesToBase64Url, encryptGlbLinkKey, randomBytes, PROBE_PLAINTEXT } from '../src/core/persistence/rv-crypto-utils';
import { getFragmentSecret, initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { clearSessionKeys, getSessionKey } from '../src/core/persistence/rv-served-bytes';
import { redactDiagnosticsText, redactUrl } from '../src/core/diagnostics/rv-diagnostics-redact';

it('scrubs before URL consumers even when replaceState throws, without exposing secrets to logs or diagnostics', async () => {
  clearSessionKeys();
  const fragment = randomBytes(32);
  const token = bytesToBase64Url(fragment);
  const password = bytesToBase64Url(randomBytes(32));
  history.replaceState(null, '', `${location.pathname}?doc=test-document#k=${token}&pw=${password}`);
  const historyLength = history.length;
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method => vi.spyOn(console, method));
  const replace = vi.spyOn(history, 'replaceState').mockImplementation(() => {
    throw new Error(`History API unavailable at ${location.href}`);
  });
  try {
    initFragmentSecret();
  } finally {
    replace.mockRestore();
  }
  try {
    // These are direct URL reads, before any per-consumer diagnostic redaction.
    const consumers = [location.href, window.location.hash, new URL(location.href).href];
    expect(consumers.every(value => !value.includes(token) && !value.includes(password))).toBe(true);
    expect(location.hash).toBe('');
    expect(history.length).toBe(historyLength);
    expect(getFragmentSecret()).toEqual(fragment);
    const salt = randomBytes(16);
    const env = await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), fragment, { salt });
    await requireHostedPassword({ encryption: { enabled: true, mode: 'link-key', probe: btoa(String.fromCharCode(...new Uint8Array(env))) } });
    expect(getSessionKey(salt)).not.toBeNull();
    expect(document.querySelector('#rv-password-gate-root')).toBeNull();
    const diagnostic = [redactUrl(location.href), redactDiagnosticsText(`https://host/published/#k=${token}&pw=${password}`)];
    const output = JSON.stringify([...consumers, ...diagnostic, ...logs.flatMap(spy => spy.mock.calls)]);
    expect(output.includes(token)).toBe(false);
    expect(output.includes(password)).toBe(false);
  } finally {
    logs.forEach(spy => spy.mockRestore());
    clearSessionKeys();
  }
});

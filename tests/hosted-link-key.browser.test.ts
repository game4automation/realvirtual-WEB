// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeAll, expect, it, vi } from 'vitest';
import {
  bytesToBase64Url, encryptGlbLinkKey, randomBytes, PROBE_INFO, PROBE_PLAINTEXT,
} from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { clearSessionKeys, decryptServedBytes, getSessionKey } from '../src/core/persistence/rv-served-bytes';

const fragment = randomBytes(32);
const salt = randomBytes(16);

beforeAll(() => {
  // pw= is deliberately unrelated: KDF 1 must ignore it entirely.
  history.replaceState(null, '', `${location.pathname}?doc=test-document#k=${bytesToBase64Url(fragment)}&pw=${bytesToBase64Url(randomBytes(32))}&view=viewer`);
  initFragmentSecret();
});

it('the full link opens without a dialog, ignores pw=, and releases document loading after probe verification', async () => {
  const probe = await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), fragment, { salt, hkdfInfo: PROBE_INFO });
  const probeB64 = btoa(String.fromCharCode(...new Uint8Array(probe)));
  for (const mode of ['link-key', undefined] as const) {
    clearSessionKeys();
    const fetchDocument = vi.fn();
    await requireHostedPassword({ encryption: { enabled: true, mode, probe: probeB64 } }).then(fetchDocument);
    expect(fetchDocument).toHaveBeenCalledOnce();
    expect(document.querySelector('#rv-password-gate-root')).toBeNull();
    expect(getSessionKey(salt)).not.toBeNull();
    const plain = new TextEncoder().encode('glTF test document');
    const env = await encryptGlbLinkKey(plain, fragment, { salt, hkdfInfo: 'models/a.glb' });
    expect(new Uint8Array(await decryptServedBytes(env))).toEqual(plain);
    await requireHostedPassword({ encryption: { enabled: true, mode, probe: probeB64 } });
  }
  expect(location.href).not.toContain(bytesToBase64Url(fragment));
  expect(location.hash).toBe('#view=viewer');
  expect(location.search).toContain('doc=test-document');
  clearSessionKeys();
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** share-pw-link.test.tsx — the `?glb=` share path unlocks from `&pw=` as well. */

import { buildEncryptedShareLinks } from '../src/core/share/rv-share-target';
import { describe, it, expect, afterEach } from 'vitest';
import { encryptGlb, bytesToBase64Url, randomBytes, FRAGMENT_BYTES } from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, resetFragmentSecretForTests, decryptModelData } from '../src/core/hmi/password-gate';

const FRAG = randomBytes(FRAGMENT_BYTES);

const initial = location.href;
afterEach(() => { resetFragmentSecretForTests(); history.replaceState(history.state, '', initial); });

it('keeps the password out of the primary link and offers it in the combined copy', () => {
  const { separate, complete } = buildEncryptedShareLinks('abc', bytesToBase64Url(FRAG), 'p&ss');
  expect(separate.link).not.toContain('pw=');
  expect(separate.password).toBe('p&ss');
  expect(complete).toBe(separate.link + '&pw=p%26ss');
});

describe('share path with &pw=', () => {
  it('decrypts without mounting the gate and scrubs the link', async () => {
    location.hash = new URL(buildEncryptedShareLinks('abc', bytesToBase64Url(FRAG), 'geheim').complete).hash;
    initFragmentSecret();
    const cipher = await encryptGlb(new TextEncoder().encode('SHARE-GEOMETRY'), 'geheim', FRAG, { iterations: 1000 });
    const out = await decryptModelData(cipher, { cancellable: true });
    expect(new TextDecoder().decode(out)).toBe('SHARE-GEOMETRY');
    expect(document.querySelector('#rv-password-gate-root')).toBeNull();
    expect(window.location.hash).toBe('');
  });
});

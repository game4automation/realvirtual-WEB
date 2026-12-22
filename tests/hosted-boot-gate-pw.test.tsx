// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * hosted-boot-gate-pw.test.tsx — a link `#k=..&pw=..` unlocks the hosted gate
 * without showing the prompt; k and pw are scrubbed from the address bar while
 * other hash params stay. (Own file: the fragment singleton is parsed once per page.)
 */

import { describe, it, expect, beforeAll } from 'vitest';
import {
  encryptGlb, bytesToBase64Url, randomBytes, FRAGMENT_BYTES, PROBE_PLAINTEXT, PROBE_INFO,
} from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { getSessionKey, clearSessionKeys } from '../src/core/persistence/rv-served-bytes';

const FRAG = randomBytes(FRAGMENT_BYTES);
const SALT = randomBytes(16);
const PW = 'richtig 2027&ä';

async function probeFor(password: string): Promise<string> {
  const env = new Uint8Array(await encryptGlb(new TextEncoder().encode(PROBE_PLAINTEXT), password, FRAG, {
    salt: SALT, iterations: 1000, hkdfInfo: PROBE_INFO,
  }));
  let bin = '';
  for (const b of env) bin += String.fromCharCode(b);
  return btoa(bin);
}

beforeAll(() => {
  window.location.hash = '#k=' + bytesToBase64Url(FRAG) + '&model=demo&pw=' + encodeURIComponent(PW);
  initFragmentSecret();
});

describe('hosted gate with &pw= in the link', () => {
  it('scrubs k and pw from the address bar and keeps other params', () => {
    expect(window.location.hash).not.toContain('k=');
    expect(window.location.hash).not.toContain('pw=');
    expect(window.location.hash).toContain('model=demo');
  });

  it('unlocks automatically with the right pw and never mounts the prompt', async () => {
    clearSessionKeys();
    const probe = await probeFor(PW);
    await requireHostedPassword({ encryption: { enabled: true, probe } });
    expect(document.querySelector('#rv-password-gate-root')).toBeNull();
    expect(getSessionKey(SALT)).not.toBeNull();
  });
});

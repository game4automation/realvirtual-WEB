// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * hosted-boot-gate-pw-wrong.test.tsx — a wrong `&pw=` falls back to the normal
 * prompt, which still reports a wrong typed password and unlocks on the right one.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { fireEvent, waitFor } from '@testing-library/dom';
import {
  encryptGlb, bytesToBase64Url, randomBytes, FRAGMENT_BYTES, PROBE_PLAINTEXT, PROBE_INFO,
} from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { getSessionKey, clearSessionKeys } from '../src/core/persistence/rv-served-bytes';

const FRAG = randomBytes(FRAGMENT_BYTES);
const SALT = randomBytes(16);
const root = () => document.querySelector('#rv-password-gate-root');
const unlock = () =>
  Array.from(document.querySelectorAll('#rv-password-gate-root button')).find((b) =>
    /unlock/i.test(b.textContent ?? ''),
  ) as HTMLButtonElement;

async function probeFor(password: string): Promise<string> {
  const env = new Uint8Array(await encryptGlb(new TextEncoder().encode(PROBE_PLAINTEXT), password, FRAG, {
    salt: SALT, iterations: 1000, hkdfInfo: PROBE_INFO,
  }));
  let bin = '';
  for (const b of env) bin += String.fromCharCode(b);
  return btoa(bin);
}

beforeAll(() => {
  window.location.hash = '#k=' + bytesToBase64Url(FRAG) + '&pw=falsch&x=1';
  initFragmentSecret();
});

describe('hosted gate with a wrong &pw=', () => {
  it('scrubs the link, shows the prompt, reports a wrong typed password and unlocks on the right one', async () => {
    expect(window.location.hash).toBe('#x=1');
    clearSessionKeys();
    const probe = await probeFor('richtig-2027');
    const pending = requireHostedPassword({ encryption: { enabled: true, probe } });
    const field = await waitFor(() => {
      const el = document.querySelector('#rv-password-gate-root input') as HTMLInputElement | null;
      if (!el) throw new Error('prompt not mounted');
      return el;
    });
    expect(getSessionKey(SALT)).toBeNull();
    fireEvent.change(field, { target: { value: 'nochmal-falsch' } });
    fireEvent.click(unlock());
    await waitFor(() => {
      if (!/Wrong password/i.test(root()?.textContent ?? '')) throw new Error('no error yet');
    });
    fireEvent.change(field, { target: { value: 'richtig-2027' } });
    fireEvent.click(unlock());
    await pending;
    expect(getSessionKey(SALT)).not.toBeNull();
  });
});

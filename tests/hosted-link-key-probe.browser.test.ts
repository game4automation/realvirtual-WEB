// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/dom';
import {
  bytesToBase64Url, encryptGlb, encryptGlbLinkKey, randomBytes, PROBE_PLAINTEXT,
} from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { clearSessionKeys, getSessionKey } from '../src/core/persistence/rv-served-bytes';

it('declared link-key fails closed for missing, unreadable, mismatched and corrupt probes, even with ?doc=', async () => {
  const fragment = randomBytes(32);
  const salt = randomBytes(16);
  history.replaceState(null, '', `${location.pathname}?doc=test-document#k=${bytesToBase64Url(fragment)}`);
  initFragmentSecret();
  const valid = new Uint8Array(await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), fragment, { salt }));
  const damaged = valid.slice();
  damaged[damaged.length - 1] ^= 1;
  const lateDamaged = new Uint8Array(await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), fragment, { salt, chunkSize: 8 }));
  lateDamaged[lateDamaged.length - 1] ^= 1;
  const unknown = valid.slice();
  unknown[5] = 2;
  const badIterations = valid.slice();
  new DataView(badIterations.buffer).setUint32(6, 1, true);
  const legacy = new Uint8Array(await encryptGlb(new TextEncoder().encode(PROBE_PLAINTEXT), 'test password', fragment, { salt, iterations: 1000 }));
  const wrongPlain = new Uint8Array(await encryptGlbLinkKey(new TextEncoder().encode('not the probe'), fragment, { salt }));
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  for (const probe of [undefined, '%%%invalid%%%', b64(valid.slice(0, 8)), b64(unknown), b64(badIterations), b64(legacy), b64(damaged), b64(lateDamaged), b64(wrongPlain)]) {
    clearSessionKeys();
    const fetchDocument = vi.fn();
    const pending = requireHostedPassword({ encryption: { enabled: true, mode: 'link-key', probe } }).then(fetchDocument);
    await waitFor(() => {
      const message = document.querySelector('#rv-password-gate-root')?.textContent ?? '';
      expect(message).toMatch(/This deploy is damaged|This link is incomplete or no longer valid/);
    });
    expect(await Promise.race([pending.then(() => true), new Promise(r => setTimeout(() => r(false), 50))])).toBe(false);
    expect(fetchDocument).not.toHaveBeenCalled();
    expect(getSessionKey(salt)).toBeNull();
    expect(document.querySelector('#rv-password-gate-root input')).toBeNull();
  }
});

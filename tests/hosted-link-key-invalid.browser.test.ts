// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Own file: an invalid fragment is terminal and cannot replace the page singleton.
import { expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/dom';
import { bytesToBase64Url, encryptGlbLinkKey, randomBytes, PROBE_PLAINTEXT } from '../src/core/persistence/rv-crypto-utils';
import { getFragmentSecret, initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { clearSessionKeys, getSessionKey } from '../src/core/persistence/rv-served-bytes';

it('an invalid fragment shows the incomplete link card without a password prompt or document fetch', async () => {
  // Other files of the same origin may leave a verified deploy key behind; this case starts without one.
  for (const k of Object.keys(sessionStorage)) if (k.startsWith('rv-hosted-link-key:')) sessionStorage.removeItem(k);
  history.replaceState(null, '', `${location.pathname}?doc=test-document#k=${bytesToBase64Url(randomBytes(31))}`);
  initFragmentSecret();
  clearSessionKeys();
  expect(getFragmentSecret()).toBeNull();
  const salt = randomBytes(16);
  const env = await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), randomBytes(32), { salt });
  const fetchDocument = vi.fn();
  const pending = requireHostedPassword({ encryption: {
    enabled: true, mode: 'link-key', probe: btoa(String.fromCharCode(...new Uint8Array(env))),
  } }).then(fetchDocument);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')?.textContent).toContain('This link is incomplete'));
  expect(await Promise.race([pending.then(() => true), new Promise(r => setTimeout(() => r(false), 50))])).toBe(false);
  expect(fetchDocument).not.toHaveBeenCalled();
  expect(getSessionKey(salt)).toBeNull();
  expect(document.querySelector('#rv-password-gate-root input')).toBeNull();
  expect(location.hash).toBe('');
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Own file: this page holds a syntactically valid but wrong fragment.
import { expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/dom';
import { bytesToBase64Url, encryptGlbLinkKey, randomBytes, PROBE_PLAINTEXT } from '../src/core/persistence/rv-crypto-utils';
import { getFragmentSecret, initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { clearSessionKeys, getSessionKey } from '../src/core/persistence/rv-served-bytes';

it('a wrong valid fragment shows a terminal message, keeps no key and loads nothing', async () => {
  history.replaceState(null, '', `${location.pathname}?doc=test-document#k=${bytesToBase64Url(randomBytes(32))}`);
  initFragmentSecret();
  clearSessionKeys();
  expect(getFragmentSecret()).not.toBeNull();
  const salt = randomBytes(16);
  const env = await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), randomBytes(32), { salt });
  const fetchDocument = vi.fn();
  const pending = requireHostedPassword({ encryption: {
    enabled: true, mode: 'link-key', probe: btoa(String.fromCharCode(...new Uint8Array(env))),
  } }).then(fetchDocument);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')?.textContent).toContain('This link is incomplete or no longer valid'));
  expect(await Promise.race([pending.then(() => true), new Promise(r => setTimeout(() => r(false), 50))])).toBe(false);
  expect(fetchDocument).not.toHaveBeenCalled();
  expect(getSessionKey(salt)).toBeNull();
  expect(document.querySelector('#rv-password-gate-root input')).toBeNull();
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Own file: the fragment singleton is parsed once per page. A reload/new tab
// at the scrubbed URL has this same missing-fragment state.
import { expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/dom';
import { encryptGlbLinkKey, randomBytes, PROBE_INFO, PROBE_PLAINTEXT } from '../src/core/persistence/rv-crypto-utils';
import { getFragmentSecret, initFragmentSecret, requireHostedPassword } from '../src/core/hmi/password-gate';
import { clearSessionKeys, getSessionKey } from '../src/core/persistence/rv-served-bytes';

it('a missing fragment shows a terminal incomplete link card and ?doc= cannot fetch a document', async () => {
  history.replaceState(null, '', `${location.pathname}?doc=test-document`);
  initFragmentSecret();
  clearSessionKeys();
  expect(getFragmentSecret()).toBeNull();
  const salt = randomBytes(16);
  const env = await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), randomBytes(32), { salt, hkdfInfo: PROBE_INFO });
  const fetchDocument = vi.fn();
  const pending = requireHostedPassword({ encryption: {
    enabled: true, mode: 'link-key', probe: btoa(String.fromCharCode(...new Uint8Array(env))),
  } }).then(fetchDocument);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')?.textContent).toContain('This link is incomplete'));
  expect(await Promise.race([pending.then(() => true), new Promise(r => setTimeout(() => r(false), 50))])).toBe(false);
  expect(fetchDocument).not.toHaveBeenCalled();
  expect(getSessionKey(salt)).toBeNull();
  expect(document.querySelector('#rv-password-gate-root input')).toBeNull();
});

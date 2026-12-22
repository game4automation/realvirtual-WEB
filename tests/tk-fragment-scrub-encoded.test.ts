// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// One initFragmentSecret() call per file: browser vitest cannot reset modules.
import { afterEach, expect, it } from 'vitest';
import { bytesToBase64Url, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, getFragmentSecret } from '../src/core/hmi/password-gate';
import { takeFragmentToken } from '../src/core/persistence/rv-fragment-tokens';

const original = location.href;
afterEach(() => { history.replaceState(null, '', original); });

it('captures and scrubs decoded secret names while preserving public params verbatim', () => {
  const token = bytesToBase64Url(randomBytes(32));
  const key = bytesToBase64Url(randomBytes(32));
  const publicParams = 'panel=a%20b&title=x+y&%70ublic=%26keep&flag';
  history.replaceState(null, '', `${location.pathname}?mode=editor#%74%6B=${token}&%6b=${key}&%70%77=hidden&${publicParams}`);
  initFragmentSecret();
  expect(location.hash).toBe(`#${publicParams}`);
  expect(location.search).toBe('?mode=editor');
  expect(takeFragmentToken('tk')).toBe(token);
  expect(takeFragmentToken('tk')).toBeNull();
  expect(bytesToBase64Url(getFragmentSecret()!)).toBe(key);
});

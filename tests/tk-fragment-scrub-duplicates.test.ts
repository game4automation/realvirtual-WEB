// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// One initFragmentSecret() call per file: browser vitest cannot reset modules.
import { afterEach, expect, it } from 'vitest';
import { bytesToBase64Url, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { initFragmentSecret, getFragmentSecret } from '../src/core/hmi/password-gate';
import { takeFragmentToken } from '../src/core/persistence/rv-fragment-tokens';

const original = location.href;
afterEach(() => { history.replaceState(null, '', original); });

it('captures the first decoded value and removes every canonical and encoded duplicate', () => {
  const token = bytesToBase64Url(randomBytes(32));
  const key = bytesToBase64Url(randomBytes(32));
  history.replaceState(null, '', `${location.pathname}#%74k=${token}&public=yes&tk=later&k=${key}&%6B=later&pw=first&%70w=second&t%6b=last`);
  initFragmentSecret();
  expect(location.hash).toBe('#public=yes');
  expect(takeFragmentToken('tk')).toBe(token);
  expect(bytesToBase64Url(getFragmentSecret()!)).toBe(key);
});

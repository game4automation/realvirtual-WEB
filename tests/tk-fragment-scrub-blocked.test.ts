// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// One initFragmentSecret() call per file: browser vitest cannot reset modules.
import { afterEach, expect, it, vi } from 'vitest';
import { initFragmentSecret, getFragmentSecret } from '../src/core/hmi/password-gate';
import { takeFragmentToken } from '../src/core/persistence/rv-fragment-tokens';

const original = location.href;
afterEach(() => { vi.restoreAllMocks(); history.replaceState(null, '', original); });

it('aborts boot and discards the captured token if encoded secrets survive replacement', () => {
  history.replaceState(null, '', `${location.pathname}#%74%6b=opening-token&public=yes`);
  vi.spyOn(history, 'replaceState').mockImplementation(() => {});
  expect(() => initFragmentSecret()).toThrow('Could not secure this link.');
  expect(takeFragmentToken('tk')).toBeNull();
  expect(getFragmentSecret()).toBeNull();
});

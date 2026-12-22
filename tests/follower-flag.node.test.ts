// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests, isFollowerBoot } from '../src/core/engine/rv-follower-flag';

afterEach(() => { vi.unstubAllGlobals(); _resetFollowerBootForTests(); });

it.each([undefined, new EventTarget(), { location: { search: '' } }])
('supports a non-browser host with window %s', window => {
  vi.stubGlobal('window', window);
  expect(isFollowerBoot()).toBe(false);
});

it.each([['?muRole=follower', true], ['?role=follower', false], ['?muRole=host', false]] as const)
('latches the boot decision for %s', (search, expected) => {
  const location = { search };
  vi.stubGlobal('window', { location });
  expect(isFollowerBoot()).toBe(expected);
  location.search = expected ? '?muRole=host' : '?muRole=follower';
  expect(isFollowerBoot()).toBe(expected);
});

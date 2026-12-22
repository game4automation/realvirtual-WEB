// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUuid } from '../src/core/engine/rv-random-uuid';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('randomUuid', () => {
  it('uses native randomUUID and reads availability on every call', () => {
    vi.stubGlobal('crypto', webcrypto);
    const native = vi.spyOn(webcrypto, 'randomUUID');
    expect(randomUuid()).toMatch(UUID_V4);
    expect(native).toHaveBeenCalledOnce();
    vi.stubGlobal('crypto', { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
    expect(randomUuid()).toMatch(UUID_V4);
    expect(native).toHaveBeenCalledOnce();
  });

  it('sets version and variant bits on bytes from getRandomValues', () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(255));
    vi.stubGlobal('crypto', { randomUUID: undefined, getRandomValues });
    expect(randomUuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(getRandomValues.mock.calls[0][0]).toHaveLength(16);
  });

  it('produces 10,000 distinct UUID v4 values without randomUUID', () => {
    vi.stubGlobal('crypto', { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
    const values = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const uuid = randomUuid();
      expect(uuid).toMatch(UUID_V4);
      values.add(uuid);
    }
    expect(values.size).toBe(10_000);
  });

  it.each([undefined, {}, { randomUUID: true, getRandomValues: true }])('uses Math.random when crypto randomness is unavailable (%j)', crypto => {
    vi.stubGlobal('crypto', crypto);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(randomUuid()).toBe('00000000-0000-4000-8000-000000000000');
    expect(random).toHaveBeenCalledTimes(16);
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { hasNativeSha256, sha256Hex } from '../src/core/engine/rv-sha256';
import * as hashing from '../src/core/engine/rv-sha256';
import { solveChallenge } from '../src/core/share/rv-share-challenge';
import { configureShareApi, ShareApiError } from '../src/core/share/rv-share-session';

it('lets a timer abort a long challenge without subtle', async () => {
  const salt = 'timer-abort-';
  const challenge = {
    algorithm: 'SHA-256', salt, signature: 'test-signature', maxnumber: 1_000_000,
    challenge: sha256Hex(new TextEncoder().encode(`${salt}999999`)),
  };
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(challenge), {
    headers: { 'Content-Type': 'application/json' },
  }));
  const restore = configureShareApi({ baseUrl: 'https://share.example/v2', fetchImpl });
  vi.stubGlobal('crypto', {});
  const attempts = vi.spyOn(hashing, 'sha256');
  const controller = new AbortController();
  let timerFired = false;
  const timer = setTimeout(() => { timerFired = true; controller.abort(); }, 5);
  try {
    expect(hasNativeSha256()).toBe(false);
    const result = solveChallenge(controller.signal);
    await expect(result).rejects.toBeInstanceOf(ShareApiError);
    await expect(result).rejects.toMatchObject({ code: 'aborted' });
    expect(timerFired).toBe(true);
    expect(attempts.mock.calls.length).toBeGreaterThan(0);
    expect(attempts.mock.calls.length).toBeLessThan(999_999);
    expect(fetchImpl).toHaveBeenCalledOnce();
  } finally {
    clearTimeout(timer);
    restore();
    attempts.mockRestore();
    vi.unstubAllGlobals();
  }
});

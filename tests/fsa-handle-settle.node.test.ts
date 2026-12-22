// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HANDLE_CALL_TIMEOUT_MS, callStoredHandle, clearHandleTimeout, handleTimeoutReason,
  settleHandleCall, trackStoredHandle,
} from '../src/core/engine/rv-local-filesystem';

afterEach(() => { vi.useRealTimers(); });

describe('settleHandleCall', () => {
  it('uses a fifteen second default deadline', () => {
    expect(HANDLE_CALL_TIMEOUT_MS).toBe(15000);
  });

  it('clears consecutive timeout evidence when a late answer arrives', async () => {
    vi.useFakeTimers();
    const key = 'late-answer-test';
    const handle = trackStoredHandle({} as FileSystemHandle, key);
    let answer!: () => void;
    try {
      for (let i = 0; i < 2; i++) {
        const pending = callStoredHandle(handle, 'queryPermission', () =>
          new Promise<void>(resolve => { answer = resolve; })).catch(() => {});
        await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS);
        await pending;
      }
      expect(handleTimeoutReason(key)).toBeDefined();
      answer();
      await Promise.resolve();
      await Promise.resolve();
      expect(handleTimeoutReason(key)).toBeUndefined();
    } finally {
      clearHandleTimeout(key);
    }
  });
  it('returns the value and clears the timer when fulfilled', async () => {
    vi.useFakeTimers();
    const value = { folder: 'healthy' };
    expect(await settleHandleCall(Promise.resolve(value))).toEqual({ ok: true, value });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns the rejection and clears the timer', async () => {
    vi.useFakeTimers();
    const error = new Error('stale handle');
    expect(await settleHandleCall(Promise.reject(error))).toEqual({ ok: false, reason: 'error', error });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out after the default deadline without waiting in real time', async () => {
    vi.useFakeTimers();
    let settled = false;
    const pending = settleHandleCall(new Promise<never>(() => {}));
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(HANDLE_CALL_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts a shorter deadline and consumes a late rejection', async () => {
    vi.useFakeTimers();
    let reject!: (error: unknown) => void;
    const promise = new Promise<never>((_resolve, fail) => { reject = fail; });
    const pending = settleHandleCall(promise, 5);
    await vi.advanceTimersByTimeAsync(5);
    expect(await pending).toEqual({ ok: false, reason: 'timeout' });
    reject(new Error('late rejection'));
    await Promise.resolve();
    expect(await pending).toEqual({ ok: false, reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

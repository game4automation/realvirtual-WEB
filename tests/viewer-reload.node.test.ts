// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { createLoadStallWatch, LOAD_STALL_TIMEOUT_MS, reloadLabel, reloadViewer } from '../src/core/hmi/viewer-reload';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('uses normal navigation, preserving the browser beforeunload confirmation path', () => {
  const reload = vi.fn();
  vi.stubGlobal('window', { location: { reload } });
  reloadViewer();
  expect(reload).toHaveBeenCalledOnce();
});

it('offers recovery only after the limit, resets on progress and stops on completion', () => {
  vi.useFakeTimers();
  const stalled = vi.fn();
  const watch = createLoadStallWatch(stalled);
  watch.start();
  vi.advanceTimersByTime(LOAD_STALL_TIMEOUT_MS - 1);
  expect(stalled).not.toHaveBeenCalledWith(true);
  watch.progress('bytes:10');
  vi.advanceTimersByTime(LOAD_STALL_TIMEOUT_MS - 1);
  watch.progress('bytes:10'); // duplicates must not postpone the deadline
  vi.advanceTimersByTime(1);
  expect(stalled).toHaveBeenLastCalledWith(true);
  watch.progress('parse');
  expect(stalled).toHaveBeenLastCalledWith(false);
  watch.stop();
  stalled.mockClear();
  vi.advanceTimersByTime(LOAD_STALL_TIMEOUT_MS);
  expect(stalled).not.toHaveBeenCalled();
});

it('uses DE/EN with document language taking precedence', () => {
  vi.stubGlobal('document', { documentElement: { lang: 'de-DE' } });
  vi.stubGlobal('navigator', { language: 'en' });
  expect(reloadLabel()).toBe('Neu laden');
  vi.stubGlobal('document', { documentElement: { lang: 'en' } });
  expect(reloadLabel()).toBe('Reload');
});

it('retains the existing unsaved-work leave confirmation for normal reload', () => {
  const boot = readFileSync(new URL('../src/boot/boot-start-model.ts', import.meta.url), 'utf8');
  const guard = boot.slice(boot.indexOf("window.addEventListener('beforeunload'"));
  expect(guard.slice(0, guard.indexOf('});'))).toContain('hasUnpersistedWork()');
  expect(guard.slice(0, guard.indexOf('});'))).toContain('e.preventDefault()');
  // Native confirmation is browser-owned; reloadViewer must not remove or bypass the guard.
  const navigation = readFileSync(new URL('../src/core/hmi/viewer-reload.ts', import.meta.url), 'utf8');
  expect(navigation).toContain('window.location.reload()');
  expect(navigation).not.toContain('removeEventListener');
});

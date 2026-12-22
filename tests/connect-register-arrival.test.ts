// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { CONNECT_OPEN_PANEL_COMMAND } from '../src/core/hmi/connect-commands';
import { applyConnectRegisterArrival } from '../src/boot/rv-connect-register-arrival';
import { whenUsageGranted } from '../src/core/hmi/usage-gate';

vi.mock('../src/core/hmi/usage-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/hmi/usage-gate')>()),
  whenUsageGranted: vi.fn(async () => {}),
}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); });

it('waits for the existing HMI consent signal without delaying its caller', async () => {
  let grant!: () => void;
  vi.mocked(whenUsageGranted).mockReturnValueOnce(new Promise<void>(resolve => { grant = resolve; }));
  const viewer = { whenSceneReady: async () => {} } as RVViewer;
  const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: undefined });
  history.replaceState(null, '', '/?connect=register&other=kept#hash');
  const task = applyConnectRegisterArrival(viewer, new URLSearchParams(location.search), false);
  await Promise.resolve();
  expect(execute).not.toHaveBeenCalled();
  expect(location.search).toContain('connect=register');
  grant(); await task;
  expect(execute).toHaveBeenCalledExactlyOnceWith(CONNECT_OPEN_PANEL_COMMAND,
    { section: 'register' }, { origin: 'ui', viewer });
  expect(location.search).toBe('?other=kept');
});

it('opens registration once after scene readiness and preserves the current URL and history state', async () => {
  vi.stubGlobal('__RV_EMBED__', false);
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const viewer = { whenSceneReady: vi.fn(() => gate) } as unknown as RVViewer;
  const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: undefined });
  history.replaceState({ retained: true }, '', '/?connect=register&model=demo#cam=1,2,3,4,5,6');
  const params = new URLSearchParams(location.search);
  const task = applyConnectRegisterArrival(viewer, params, false);
  const duplicate = applyConnectRegisterArrival(viewer, params, false);
  expect(execute).not.toHaveBeenCalled();
  expect(location.search).toContain('connect=register');
  // Arrival uses the live URL, including changes made while readiness was pending.
  history.replaceState(history.state, '', '/?connect=register&model=demo&other=kept#cam=1,2,3,4,5,6');
  ready(); await Promise.all([task, duplicate]);
  expect(execute).toHaveBeenCalledExactlyOnceWith(CONNECT_OPEN_PANEL_COMMAND,
    { section: 'register' }, { origin: 'ui', viewer });
  expect(location.search).toBe('?model=demo&other=kept');
  expect(location.hash).toBe('#cam=1,2,3,4,5,6');
  expect(history.state).toEqual({ retained: true });
});

it.each(['foo', ''])('removes unknown connect=%s without dispatching', async value => {
  vi.stubGlobal('__RV_EMBED__', false);
  const viewer = { whenSceneReady: vi.fn(async () => {}) } as unknown as RVViewer;
  const execute = vi.spyOn(commandRegistry, 'execute');
  history.replaceState(null, '', `/?connect=${value}&other=kept#hash`);
  await applyConnectRegisterArrival(viewer, new URLSearchParams(location.search), false);
  expect(execute).not.toHaveBeenCalled();
  expect(location.search).toBe('?other=kept');
  expect(location.hash).toBe('#hash');
});

it.each([false, true])('does nothing without the parameter (embed=%s)', async embed => {
  vi.stubGlobal('__RV_EMBED__', embed);
  const viewer = { whenSceneReady: vi.fn() } as unknown as RVViewer;
  const execute = vi.spyOn(commandRegistry, 'execute');
  history.replaceState(null, '', '/?model=demo#hash');
  const replace = vi.spyOn(history, 'replaceState');
  await applyConnectRegisterArrival(viewer, new URLSearchParams(location.search), embed);
  expect(execute).not.toHaveBeenCalled();
  expect(viewer.whenSceneReady).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it.each(['register', 'foo'])('ignores connect=%s entirely in embed', async value => {
  vi.stubGlobal('__RV_EMBED__', true);
  const viewer = { whenSceneReady: vi.fn() } as unknown as RVViewer;
  const execute = vi.spyOn(commandRegistry, 'execute');
  history.replaceState(null, '', `/?connect=${value}&other=kept#hash`);
  const replace = vi.spyOn(history, 'replaceState');
  await applyConnectRegisterArrival(viewer, new URLSearchParams(location.search), true);
  expect(execute).not.toHaveBeenCalled();
  expect(viewer.whenSceneReady).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

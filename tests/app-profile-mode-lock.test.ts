// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D8 — the owner-checked application lock of the ModeManager. `lock(…, { source: 'app' })`
 * hands back a handle, only `unlock(handle)` releases it, deployment / restricted / share locks win,
 * and a late settle of a request never changes a later state.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { ModeManager, type ModeHost, type ModeLockHandle, type ModePluginSets } from '../src/core/rv-mode-manager';

const EMPTY: ModePluginSets = { enable: [], disable: [], activateHooks: [], deactivateHooks: [] };

function manager(): ModeManager {
  const host: ModeHost = {
    viewer: {} as never, pluginsForMode: () => EMPTY,
    enablePlugin: () => {}, disablePlugin: () => {}, callPlugin: () => {}, setContext: () => {}, emit: () => {},
  };
  const m = new ModeManager(host);
  m.register({ id: 'hmi', label: 'HMI', order: 10 });
  m.register({ id: 'editor', label: 'Editor', order: 20 });
  m.register({ id: 'planner', label: 'Planner', order: 30 });
  return m;
}

beforeEach(() => { try { localStorage.removeItem('rv-active-mode'); } catch { /* ignore */ } });

const handleOf = (value: unknown): ModeLockHandle => {
  expect(value).toMatchObject({ lockId: expect.anything() });
  return value as ModeLockHandle;
};

describe('owner-checked lock', () => {
  it('locks the mode, switches to it and refuses another mode', async () => {
    const m = manager();
    m.setMode('hmi');
    const handle = handleOf(await m.lock('editor', { source: 'app' }));
    expect(m.lockedMode).toBe('editor');
    expect(m.activeMode).toBe('editor');
    m.setMode('planner');
    expect(m.activeMode).toBe('editor');
    m.unlock(handle);
    expect(m.lockedMode).toBeNull();
  });

  it('unlock without a handle, or with a foreign one, leaves the application lock in place', async () => {
    const m = manager();
    const handle = handleOf(await m.lock('editor', { source: 'app' }));
    m.unlock();
    expect(m.lockedMode).toBe('editor');
    m.unlock({ lockId: Symbol('foreign') });
    expect(m.lockedMode).toBe('editor');
    m.unlock(handle);
    m.unlock(handle);
    expect(m.lockedMode).toBeNull();
  });

  it('a handle does not release a later lock of another source', async () => {
    const m = manager();
    const handle = handleOf(await m.lock('editor', { source: 'app' }));
    expect(await m.lock('hmi', { source: 'deployment' })).toBe(true);
    m.unlock(handle);
    expect(m.lockedMode).toBe('hmi');
    expect(m.lockSource).toBe('deployment');
  });

  it('keeps unlock() for every other source exactly as before', async () => {
    const m = manager();
    expect(await m.lock('hmi', { source: 'deployment' })).toBe(true);
    m.unlock();
    expect(m.lockedMode).toBeNull();
  });

  it('reports the handle through acquired() before the switch settles', () => {
    const m = manager();
    let seen: ModeLockHandle | null = null;
    const result = m.lock('editor', { source: 'app', acquired: (handle) => { seen = handle; } });
    expect(seen).not.toBeNull();
    expect(result).toBe(seen);
  });
});

describe('precedence', () => {
  it.each(['deployment', 'restricted'] as const)('does not lock over a %s lock', async (source) => {
    const m = manager();
    expect(await m.lock('hmi', { source })).toBe(true);
    expect(await m.lock('editor', { source: 'app' })).toBe(false);
    expect(m.lockedMode).toBe('hmi');
    expect(m.lockSource).toBe(source);
  });

  it('does not lock over a share (document) lock', async () => {
    const m = manager();
    m.beginDocument(1);
    expect(await m.lock('hmi', { source: 'share-link', docGen: 1 })).toBe(true);
    expect(await m.lock('editor', { source: 'app' })).toBe(false);
    expect(m.lockedMode).toBe('hmi');
  });

  it('does not lock an unknown mode', async () => {
    const m = manager();
    expect(await m.lock('nonexistent', { source: 'app' })).toBe(false);
    expect(m.lockedMode).toBeNull();
  });
});

describe('document changes', () => {
  it('survives a new logical document of the same app (the manager keeps the handle) and ends by handle', async () => {
    const m = manager();
    const handle = handleOf(await m.lock('editor', { source: 'app' }));
    m.beginDocument(5);
    expect(m.lockedMode).toBe('editor');
    m.unlock(handle);
    expect(m.lockedMode).toBeNull();
  });

  it('a late settle of a superseded request changes nothing', async () => {
    const m = manager();
    const first = handleOf(await m.lock('editor', { source: 'app' }));
    m.unlock(first);
    const second = handleOf(await m.lock('planner', { source: 'app' }));
    m.unlock(first); // the first handle is spent
    expect(m.lockedMode).toBe('planner');
    m.unlock(second);
  });
});

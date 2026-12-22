// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadMultiuserSettings, migrateMultiuserSettings, saveMultiuserSettings } from '../src/core/hmi/multiuser-settings-store';
import { HOSTED_RELAY_URL } from '../src/core/multiuser/rv-mu-join-gate';

afterEach(() => vi.unstubAllGlobals());
describe('multiuser settings v2 migration', () => {
  it('defaults to auto and strips all legacy connection and autojoin flags', () => {
    expect(migrateMultiuserSettings(undefined)).toMatchObject({ v: 2, transport: 'auto', hostedConsentGiven: false });
    const migrated = migrateMultiuserSettings({ connectionMode: 'local', serverUrl: 'ws://foreign.example',
      role: 'operator', autoJoin: true, autoConnect: true, hostedConsentGiven: true });
    expect(migrated).toMatchObject({ v: 2, role: 'observer', transport: 'auto', relayUrl: 'ws://foreign.example', hostedConsentGiven: false });
    for (const key of ['autoJoin', 'autojoin', 'autoConnect', 'connectionMode', 'serverUrl']) expect(migrated).not.toHaveProperty(key);
  });
  it('maps relay mode into transport and keeps follower roles', () => {
    expect(migrateMultiuserSettings({ connectionMode: 'relay', relayUrl: HOSTED_RELAY_URL, role: 'follower' }))
      .toMatchObject({ transport: 'hosted', role: 'follower' });
    expect(migrateMultiuserSettings({ connectionMode: 'relay', relayUrl: 'ws://machine/multiuser' }).transport).toBe('connect');
  });
  it('persists the migration on first load and retains only v2 hosted consent', () => {
    const stored = new Map([['rv-multiuser-settings', JSON.stringify({ settingsVersion: 1, role: 'operator', autoJoin: true })]]);
    const setItem = vi.fn((key: string, value: string) => { stored.set(key, value); });
    vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem });
    const settings = loadMultiuserSettings();
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stored.get('rv-multiuser-settings')!)).toEqual(settings);
    loadMultiuserSettings(); expect(setItem).toHaveBeenCalledTimes(1);
    saveMultiuserSettings({ ...settings, hostedConsentGiven: true });
    expect(loadMultiuserSettings().hostedConsentGiven).toBe(true);
    expect(migrateMultiuserSettings({ settingsVersion: 2, transport: 'same-machine', hostedConsentGiven: true }))
      .toMatchObject({ v: 2, transport: 'same-machine', hostedConsentGiven: true });
  });
  it('recovers from invalid JSON without a DOM', () => {
    vi.stubGlobal('localStorage', { getItem: () => '{broken', setItem: vi.fn() });
    expect(loadMultiuserSettings()).toEqual(migrateMultiuserSettings(undefined));
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppConfig, type RVAppConfig } from '../src/core/rv-app-config';
import {
  setShareEnabled, shareRefusal, shareSettingState, subscribeShareSetting,
  SHARE_DISABLED_REASON, SHARE_ADMIN_DISABLED_REASON,
} from '../src/core/share/rv-share-setting';

beforeEach(() => { localStorage.removeItem('rv-share-enabled'); setAppConfig({}); });
afterEach(() => { localStorage.removeItem('rv-share-enabled'); setAppConfig({}); });

describe('sharing policy resolution', () => {
  it.each<[RVAppConfig['share'], string | null, boolean, boolean]>([
    [undefined, null, false, false], [{ allowed: true }, null, false, false],
    [{ default: true }, null, true, false], [{ default: false }, null, false, false],
    [undefined, '1', true, false], [undefined, '0', false, false],
    [{ default: true }, '0', false, false], [{ default: false }, '1', true, false],
    [{ allowed: false }, '1', false, true], [{ allowed: false, default: true }, null, false, true],
    [{ default: true }, 'invalid', true, false],
  ])('resolves policy %j and stored %s', (share, stored, enabled, locked) => {
    setAppConfig({ share });
    if (stored !== null) localStorage.setItem('rv-share-enabled', stored);
    expect(shareSettingState()).toEqual({ enabled, locked });
    expect(shareSettingState()).toBe(shareSettingState());
    expect(shareRefusal()).toBe(enabled ? null : locked ? SHARE_ADMIN_DISABLED_REASON : SHARE_DISABLED_REASON);
  });

  it('persists explicit choices and notifies subscribers', () => {
    const cb = vi.fn(); const unsubscribe = subscribeShareSetting(cb);
    try {
      setShareEnabled(true);
      expect(localStorage.getItem('rv-share-enabled')).toBe('1');
      expect(shareSettingState().enabled).toBe(true);
      setShareEnabled(false);
      expect(localStorage.getItem('rv-share-enabled')).toBe('0');
      expect(cb).toHaveBeenCalledTimes(2);
    } finally { unsubscribe(); }
  });

  it('does not change the stored choice or notify while locked', () => {
    localStorage.setItem('rv-share-enabled', '1');
    setAppConfig({ share: { allowed: false } });
    const cb = vi.fn(); const unsubscribe = subscribeShareSetting(cb);
    try {
      setShareEnabled(false); setShareEnabled(true);
      expect(localStorage.getItem('rv-share-enabled')).toBe('1');
      expect(shareSettingState()).toEqual({ enabled: false, locked: true });
      expect(cb).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it('notifies on the storage key and clearing storage, and unsubscribes', () => {
    const cb = vi.fn(); const unsubscribe = subscribeShareSetting(cb);
    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated' }));
    expect(cb).not.toHaveBeenCalled();
    localStorage.setItem('rv-share-enabled', '1');
    window.dispatchEvent(new StorageEvent('storage', { key: 'rv-share-enabled', newValue: '1' }));
    expect(shareSettingState().enabled).toBe(true);
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(shareSettingState().enabled).toBe(false);
    expect(cb).toHaveBeenCalledTimes(2);
    unsubscribe();
    window.dispatchEvent(new StorageEvent('storage', { key: 'rv-share-enabled' }));
    expect(cb).toHaveBeenCalledTimes(2);
  });
});

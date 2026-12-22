// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach } from 'vitest';
import { loadMultiuserSettings, saveMultiuserSettings } from '../src/core/hmi/multiuser-settings-store';

describe('MultiuserSettings v2 browser persistence', () => {
  beforeEach(() => localStorage.removeItem('rv-multiuser-settings'));
  it('defaults to automatic local/CONNECT transport without hosted consent', () => {
    expect(loadMultiuserSettings()).toMatchObject({ v: 2, transport: 'auto', hostedConsentGiven: false,
      relayUrl: 'wss://download.realvirtual.io/relay' });
  });
  it('round-trips proposals and hosted consent without autojoin fields', () => {
    const settings = { ...loadMultiuserSettings(), transport: 'hosted' as const, relayUrl: 'wss://example.com/relay',
      displayName: 'TestUser', role: 'follower' as const, joinCode: 'ABC123', hostedConsentGiven: true };
    saveMultiuserSettings(settings);
    expect(loadMultiuserSettings()).toEqual(settings);
    expect(JSON.parse(localStorage.getItem('rv-multiuser-settings')!)).not.toHaveProperty('autoJoin');
  });
});

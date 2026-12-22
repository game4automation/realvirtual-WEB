// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { decideJoin, HOSTED_RELAY_URL, type JoinGateInput } from '../src/core/multiuser/rv-mu-join-gate';

const input: JoinGateInput = {
  relayUrl: 'wss://foreign.example/relay', pageOrigin: 'https://viewer.example',
  transport: 'auto', fromLink: true, hostedConsentGiven: false,
};
describe('multiuser join gate (9.3b)', () => {
  it('asks for a foreign relay on every link and explicit UI request', () => {
    for (const fromLink of [true, false]) expect(decideJoin({ ...input, fromLink }).action).toBe('confirm-foreign-relay');
    expect(decideJoin(input).relayUrl).toBe(input.relayUrl);
  });
  it('trusts only CONNECT serving this page, including scheme and port', () => {
    const own = { ...input, pageOrigin: 'http://machine:5100', connectOrigin: 'http://machine:5100' };
    expect(decideJoin({ ...own, relayUrl: 'ws://machine:5100/multiuser' }).action).toBe('connect');
    expect(decideJoin({ ...own, relayUrl: 'ws://machine:5101/multiuser' }).action).toBe('confirm-foreign-relay');
    expect(decideJoin({ ...input, relayUrl: 'wss://viewer.example/relay' }).action).toBe('confirm-foreign-relay');
    expect(decideJoin({ ...input, connectOrigin: 'https://foreign.example' }).action).toBe('confirm-foreign-relay');
  });
  it('requires hosted consent even for its default address or its own page origin', () => {
    for (const relayUrl of ['', HOSTED_RELAY_URL, 'wss://download.realvirtual.io:443/relay']) {
      expect(decideJoin({ ...input, relayUrl, transport: 'hosted' }).action).toBe('confirm-hosted');
    }
    expect(decideJoin({ ...input, relayUrl: HOSTED_RELAY_URL, pageOrigin: 'https://download.realvirtual.io',
      connectOrigin: 'https://download.realvirtual.io' }).action).toBe('confirm-hosted');
    expect(decideJoin({ ...input, relayUrl: HOSTED_RELAY_URL, fromLink: false, hostedConsentGiven: true }).action).toBe('connect');
  });
  it('a saved hosted consent does not silently accept a new link', () => {
    expect(decideJoin({ ...input, relayUrl: HOSTED_RELAY_URL, hostedConsentGiven: true }).action).toBe('confirm-foreign-relay');
  });
  it('never uses a same-machine selection to bypass a foreign address', () => {
    expect(decideJoin({ ...input, transport: 'same-machine' }).action).toBe('confirm-foreign-relay');
    expect(decideJoin({ ...input, transport: 'same-machine', relayUrl: '' }).action).toBe('confirm-foreign-relay');
    expect(decideJoin({ ...input, transport: 'same-machine', relayUrl: '', fromLink: false }).action).toBe('connect');
  });
  it('does not trust malformed URLs, userinfo or lookalike hostnames', () => {
    for (const relayUrl of ['invalid', 'javascript:alert(1)', 'wss://viewer.example@foreign.example/relay',
      'wss://download.realvirtual.io.evil.example/relay']) {
      expect(decideJoin({ ...input, relayUrl }).action).toBe('confirm-foreign-relay');
    }
  });
});

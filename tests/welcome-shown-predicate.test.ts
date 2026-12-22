// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { welcomeWillShow, WELCOME_AUTO_OPEN_UI_ELEMENT_ID } from '../src/core/hmi/welcome-modal-store';
import { _resetStore, activateContext, registerUIElement } from '../src/core/hmi/ui-context-store';
import { applyConnectAgentApproval } from '../src/core/hmi/ai-consent-store';
import { _resetConnectStore, setServerUrl } from '../src/core/hmi/connect-state';
import { hasDeepLink } from '../src/core/rv-entry-intent';
import { DEMO_TERMS_VERSION, hasTermsConsent, revokeTermsConsent } from '../src/core/hmi/terms-consent-store';
import { TERMS_CONSENT_KEY, TERMS_NOTICE_SEEN_PREFIX } from '../src/core/hmi/rv-storage-keys';
import { _resetTermsNoticeForTests, hasSeenTermsNotice, markTermsNoticeSeen } from '../src/core/hmi/terms-notice-store';

const entry = vi.hoisted(() => ({ deepLinked: false }));
vi.mock('../src/core/rv-entry-intent', async original => ({
  ...await original<typeof import('../src/core/rv-entry-intent')>(),
  hadDeepLinkAtEntry: () => entry.deepLinked,
}));
const originalUrl = location.href;
const setSearch = (search = '') => history.replaceState(null, '', `${location.pathname}${search}`);

beforeEach(() => {
  setSearch(); entry.deepLinked = false;
  localStorage.clear(); revokeTermsConsent();
  _resetStore(); _resetConnectStore(); _resetTermsNoticeForTests();
  setServerUrl(location.origin); applyConnectAgentApproval(location.origin, null);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  history.replaceState(null, '', originalUrl);
  localStorage.clear(); revokeTermsConsent();
  _resetStore(); _resetConnectStore(); _resetTermsNoticeForTests();
});

describe('plan-2666 9.10: welcomeWillShow', () => {
  it('predicts a fresh welcome before scene readiness, with no pending-state duplicate', () => {
    expect(welcomeWillShow()).toBe(true);
    expect(welcomeWillShow(false)).toBe(false);
  });
  it('honours stored dismissal and welcome=0', () => {
    localStorage.setItem('rv-welcome-dismissed', '1');
    expect(welcomeWillShow()).toBe(false);
    localStorage.removeItem('rv-welcome-dismissed');
    setSearch('?welcome=0');
    expect(welcomeWillShow()).toBe(false);
    setSearch('?welcome=1');
    expect(welcomeWillShow()).toBe(true);
  });
  it.each(['mode:viewer', 'hosted'])('honours the %s visibility rule and deployment overrides', context => {
    activateContext(context);
    expect(welcomeWillShow()).toBe(false);
    registerUIElement(WELCOME_AUTO_OPEN_UI_ELEMENT_ID, {});
    expect(welcomeWillShow()).toBe(true);
  });
  it.each(['mode:hmi', 'mode:planner', 'mode:editor', 'mode:des', 'mode:commissioning'])('allows %s', context => {
    activateContext(context);
    expect(welcomeWillShow()).toBe(true);
  });
  it.each(['doc', 'project', 'projectUrl', 'connect', 'mode', 'model', 'scene', 'glb', 'library', 'part',
    'entry', 'service', 'scenario', 'kiosk', 'joinCode', 'code'])('uses the latched %s deep-link intent after history changes', key => {
    entry.deepLinked = hasDeepLink(`?${key}=value`);
    expect(welcomeWillShow()).toBe(false);
    setSearch(); // boot may already have rewritten the address
    expect(welcomeWillShow()).toBe(false);
  });
  it.each(['k', 'pw', 'tk'])('honours a secret-fragment %s deep link without retaining its value', key => {
    entry.deepLinked = hasDeepLink('', `#${key}=value`);
    expect(welcomeWillShow()).toBe(false);
  });
  it('honours recording suppression and its explicit welcome override', () => {
    setSearch('?recording=1');
    expect(welcomeWillShow()).toBe(false);
    setSearch('?recording=1&recordingWelcome=1');
    expect(welcomeWillShow()).toBe(true);
  });
  it('honours same-origin CONNECT license approval without creating consent', () => {
    applyConnectAgentApproval(location.origin, { licenseAccepted: true, alwaysAllow: false, version: 'old-ai-version' });
    expect(welcomeWillShow()).toBe(false);
    expect(hasTermsConsent('demo')).toBe(false);
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
  });
});

describe('notice seen is versioned independently of consent', () => {
  it('survives a new session only for the dismissed version', () => {
    markTermsNoticeSeen();
    expect(localStorage.getItem(`${TERMS_NOTICE_SEEN_PREFIX}${DEMO_TERMS_VERSION}`)).toBe('1');
    _resetTermsNoticeForTests();
    expect(hasSeenTermsNotice()).toBe(true);
    expect(hasSeenTermsNotice('next-terms-version')).toBe(false);
    expect(hasTermsConsent('demo')).toBe(false);
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
  });
  it.each(['methods', 'getter'])('blocked storage (%s) keeps dismissal for one session without granting consent', failure => {
    if (failure === 'methods') {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked read'); });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked write'); });
    } else {
      vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('blocked access'); });
    }
    expect(hasSeenTermsNotice()).toBe(false);
    markTermsNoticeSeen();
    expect(hasSeenTermsNotice()).toBe(true);
    expect(hasSeenTermsNotice('next-terms-version')).toBe(false);
    expect(hasTermsConsent('demo')).toBe(false);
    _resetTermsNoticeForTests(); // next page session
    expect(hasSeenTermsNotice()).toBe(false);
    vi.restoreAllMocks();
    expect(localStorage.getItem(TERMS_CONSENT_KEY)).toBeNull();
    expect(localStorage.getItem(`${TERMS_NOTICE_SEEN_PREFIX}${DEMO_TERMS_VERSION}`)).toBeNull();
  });
});

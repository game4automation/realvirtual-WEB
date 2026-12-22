// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { DEMO_TERMS_VERSION } from './terms-consent-store';
import { readLocalStorage, writeLocalStorage, TERMS_NOTICE_SEEN_PREFIX } from './rv-storage-keys';

// Storage may be unavailable (including the localStorage getter itself).
// Keep dismissals for this page session even when they cannot be persisted.
const sessionSeen = new Set<string>();

export function hasSeenTermsNotice(version = DEMO_TERMS_VERSION): boolean {
  return sessionSeen.has(version) || readLocalStorage(`${TERMS_NOTICE_SEEN_PREFIX}${version}`) === '1';
}

/** OK and X record only that the notice was seen. Action consent is independent. */
export function markTermsNoticeSeen(version = DEMO_TERMS_VERSION): void {
  sessionSeen.add(version);
  writeLocalStorage(`${TERMS_NOTICE_SEEN_PREFIX}${version}`, '1');
}

export function _resetTermsNoticeForTests(): void {
  if (import.meta.env.PROD) throw new Error('_resetTermsNoticeForTests() must not be called in production');
  sessionSeen.clear();
}

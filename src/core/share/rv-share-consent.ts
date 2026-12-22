// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { hasShareTerms, type ShareTermsAcceptance } from './rv-share-session';

export const SHARE_CONSENT_KEY = 'rv-share-terms-accepted';

export interface ShareConsent {
  version: string;
  acceptedAt: string;
}

export function loadShareConsent(currentVersion: string): ShareConsent | null {
  try {
    const raw = readLocalStorage(SHARE_CONSENT_KEY);
    if (!raw) return null;
    const consent = JSON.parse(raw) as ShareConsent | null;
    if (!consent || consent.version !== currentVersion || !hasShareTerms(buildTermsAcceptance(consent))) return null;
    return { version: consent.version, acceptedAt: consent.acceptedAt };
  } catch { return null; }
}

export function saveShareConsent(version: string, acceptedAt = new Date().toISOString()): ShareConsent {
  const consent = { version, acceptedAt };
  try { writeLocalStorage(SHARE_CONSENT_KEY, JSON.stringify(consent)); } catch { /* Consent can live in memory. */ }
  return consent;
}

export function clearShareConsent(): void {
  try { removeLocalStorage(SHARE_CONSENT_KEY); } catch { /* Storage is optional. */ }
}

export function buildTermsAcceptance(consent: ShareConsent): ShareTermsAcceptance {
  return { demoNoWarranty: true, publicLink: true, rightsAndTerms: true,
    version: consent.version, acceptedAt: consent.acceptedAt };
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Plain text for failed license actions, loaded on demand by both viewer and embed.
import { humanizeReason, sanitizeSeatHolders,
  type LicenseActionLink, type LicenseSeatHolder } from './license-store';

export function offlineActivationErrorMessage(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'LICENSE_FINGERPRINT_MISMATCH':
      return 'This licence was issued for a different computer. Create the request code on this computer and request a new licence in the portal.';
    case 'LICENSE_TOKEN_SIGNATURE_INVALID':
    case 'LICENSE_TOKEN_KID_UNKNOWN':
      return 'The licence signature is invalid. Copy the complete token from the portal or use the downloaded .rvlic file unchanged.';
    case 'LICENSE_TOKEN_EMPTY':
    case 'LICENSE_TOKEN_MALFORMED':
    case 'LICENSE_TOKEN_BASE64URL_INVALID':
    case 'LICENSE_TOKEN_JSON_INVALID':
    case 'LICENSE_TOKEN_HEADER_INVALID':
    case 'JSON_INVALID':
    case 'HEADER_INVALID':
      return 'This is not a valid realvirtual CONNECT licence token. Copy the complete token from the portal or choose the downloaded .rvlic file.';
    case 'LICENSE_OFFLINE_KEY_REQUIRED':
    case 'LICENSE_OFFLINE_KEY_INVALID':
      return 'Enter your licence key in the format LIC-XXXX-XXXX-XXXX.';
    case 'LICENSE_OFFLINE_EMAIL_INVALID':
      return 'Enter a valid email address, or leave the optional email field empty.';
    case 'LICENSE_FINGERPRINT_UNAVAILABLE':
      return 'The hardware fingerprint is unavailable on this computer. Please contact realvirtual support.';
    case 'LICENSE_STORE_UNAVAILABLE':
      return 'CONNECT could not store the licence. Check that its data directory is writable, then try again.';
    default:
      return code ? humanizeReason(code) : fallback;
  }
}

export const LICENSE_MOVE_DOCS_URL =
  'https://realvirtual.io/doc/web/connect/getting-started/licensing/#moving-a-seat-to-another-machine';

/** Operator-facing sentence for a rejected `POST /license/activate`; unknown codes fall back to `humanizeReason`. */
export function activationErrorMessage(
  code: string | undefined,
  detail: { devices?: LicenseSeatHolder[]; fallback?: string } = {},
): string {
  switch (code) {
    case 'LICENSE_ACTIVATION_SEAT_IN_USE': {
      const devices = sanitizeSeatHolders(detail.devices);
      if (devices.length === 1) {
        const since = devices[0].activatedAt ? ` (since ${devices[0].activatedAt})` : '';
        return `This license is active on ${devices[0].hostname}${since}. Deactivate it there or release it in the customer portal.`;
      }
      return 'All seats of this license are in use. Deactivate one computer or release it in the customer portal.';
    }
    case 'LICENSE_ACTIVATION_SEAT_CHANGE_LIMIT':
      return 'The seat-change limit of this license is reached. Contact info@realvirtual.io.';
    case 'LICENSE_ACTIVATION_LICENSE_INACTIVE':
      return 'This license is not active. Contact info@realvirtual.io.';
    case 'LICENSE_ACTIVATION_REJECTED':
      return 'The license key was not accepted. Check the key for typing errors.';
    default:
      return code ? humanizeReason(code) : (detail.fallback ?? humanizeReason(undefined));
  }
}

/** Operator-facing sentence for a rejected `POST /license/deactivate`. */
export function deactivationErrorMessage(code: string | undefined, fallback?: string): string {
  if (code === 'LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT') {
    return 'The seat-change limit of this license is reached. Contact info@realvirtual.io.';
  }
  return code ? humanizeReason(code) : (fallback ?? humanizeReason(undefined));
}

/** Links for the seat-related rejection codes: the portal (only an https URL CONNECT supplied) and the docs. */
export function rejectionLinks(code: string | undefined, portalUrl: string | undefined): LicenseActionLink[] {
  if (code !== 'LICENSE_ACTIVATION_SEAT_IN_USE'
    && code !== 'LICENSE_ACTIVATION_SEAT_CHANGE_LIMIT'
    && code !== 'LICENSE_DEACTIVATION_SEAT_CHANGE_LIMIT') return [];
  const links: LicenseActionLink[] = [];
  if (portalUrl) links.push({ label: 'Open customer portal', href: portalUrl });
  links.push({ label: 'How to move a license', href: LICENSE_MOVE_DOCS_URL });
  return links;
}

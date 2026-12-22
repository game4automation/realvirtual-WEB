// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const SHARE_TERMS_URL = 'https://realvirtual.io/en/terms/#part-e';
export const SHARE_CONTACT_URL = 'https://realvirtual.io/en/order/?mode=quote';
export const SHARE_CTA_URL = 'https://realvirtual.io/web';

export const SHARE_REPORT_REASONS = ['illegal', 'malware', 'copyright', 'other'] as const;
export type ShareReportReason = typeof SHARE_REPORT_REASONS[number];

/** Only absolute HTTPS URLs may become links in the share UI. */
export function shareHttpsUrl(value: string): string | undefined {
  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

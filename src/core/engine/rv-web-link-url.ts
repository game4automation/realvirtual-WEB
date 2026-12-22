// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isSafeExternalUrl } from './rv-external-url';

export type WebLinkUrlKind = 'empty' | 'web' | 'relative' | 'rejected';

/** Runtime safeguard for WebLink targets; authored values use schema constraints. */
export function classifyWebLinkUrl(value: unknown): WebLinkUrlKind {
  if (typeof value !== 'string') return 'rejected';
  const url = value;
  if (!url) return 'empty';
  // Browsers ignore some control characters while parsing a scheme. Refuse them
  // before the relative-path resolver can reinterpret the input as a doc slug.
  if (/^\s|[\u0000-\u001f\u007f\u2028\u2029]/u.test(url) || /^[\\/]{2}/.test(url)) return 'rejected';
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return /^https?:\/\/[^\s/?#\\]\S*$/i.test(url) && isSafeExternalUrl(url) ? 'web' : 'rejected';
  }
  // No segment may become a scheme after the backend normalises the path.
  return url.includes(':') ? 'rejected' : 'relative';
}

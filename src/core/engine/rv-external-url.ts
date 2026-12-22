// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-external-url — shared URL validation and external-tab opening for engine
 * hosts and the context-sensitive help HMI.
 *
 * CONSTRUCTION RULE — do not break it: `openExternal()` must be reachable
 * SYNCHRONOUSLY from the user's event handler. Any `await` between the click
 * and the `window.open()` call makes popup blockers swallow the tab. Everything
 * this module and `deriveHelpTopic()` do is therefore pure and synchronous.
 */

/**
 * True when `url` may be opened from AUTHORED content (plan-529 `WebLabel.Url`):
 * a string that parses as an ABSOLUTE `http:`/`https:` URL. `new URL('javascript:…')`
 * parses fine, so the protocol allow-list is the actual guard; relative,
 * `data:`, `file:`, `javascript:` and malformed values are rejected.
 */
export function isSafeExternalUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

/** Returns true only for absolute HTTP and HTTPS URLs. */
export function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Open a URL in a new browser tab. `noopener,noreferrer` severs `window.opener`
 * so the documentation page can never reach back into the running HMI.
 *
 * Must be called synchronously from the originating event handler.
 */
export function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

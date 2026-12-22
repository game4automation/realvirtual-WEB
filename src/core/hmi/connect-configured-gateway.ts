// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The deployment's shared CONNECT gateway (`settings.json` `connectUrl`): a web server (e.g. IIS)
 * serves the viewer and forwards a path such as `/connect/` to ONE CONNECT that every browser uses.
 * Loaded on demand by the CONNECT plugin, so it costs the boot entry nothing.
 */

import { _store, hasStoredServerUrl } from './connect-state';

/**
 * Resolve a deployment `connectUrl` against the page address. Relative values (`connect/`,
 * `/connect`) become absolute; a trailing slash is dropped because every caller appends
 * `/health`, `/ws`, ... itself. Returns null for an empty, malformed or non-http(s) value.
 */
export function resolveConfiguredGatewayUrl(raw: unknown, pageHref: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim(), pageHref);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.search = '';
    u.hash = '';
    return u.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Apply the deployment's gateway URL at boot. A URL this browser already holds (typed in the
 * CONNECT panel) wins; the configured one is NOT written to storage, so a later change in
 * `settings.json` reaches every browser on its next load. Returns true when it was applied, which
 * also means the page-load probe may use it without a first explicit Connect.
 */
export function applyConfiguredGatewayUrl(raw: unknown): boolean {
  let href: string;
  try { href = window.location.href; } catch { return false; }
  const url = resolveConfiguredGatewayUrl(raw, href);
  if (!url || hasStoredServerUrl()) return false;
  if (_store.getSnapshot().serverUrl !== url) _store.set({ serverUrl: url });
  return true;
}

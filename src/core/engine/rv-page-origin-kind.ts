// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const SHARED_HOSTED_ORIGIN = 'https://web.realvirtual.io';

/** Only a built chunk locates the deploy (plugins 5a, D-sec3c-build-base). */
export function viewerBuildDirectory(moduleUrl = import.meta.url): URL | null {
  const module = new URL(moduleUrl);
  if (!/^https?:$/.test(module.protocol) || !/\/assets\/[^/]+\.js$/.test(module.pathname)
    || /%(?:25|2f|5c)/i.test(module.pathname)) return null;
  return new URL('../', module);
}

/** Match canonical IPs (plugins 5a, D-sec3c-review). */
export function isConnectOrLoopback(page: URL): boolean {
  const host = page.hostname.replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0'
    || /^127(?:\.\d{1,3}){3}$/.test(host)
    || host === '[::]' || host === '[::1]' || host === '[::ffff:0:0]'
    || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host)) return true;
  try {
    // Empty cookies leave CONNECT reliant on root builds (plugins 5a, D-sec3c-build-base).
    const cookie = typeof document === 'undefined' ? '' : document.cookie;
    return cookie.split(';').some(entry => entry.trim().startsWith('rv_connect_origin='));
  } catch { return true; }
}

/** Marker only, never a URL base (plugins 5a, D-selfhosted-marker-landing). */
export function validSelfHostedBase(base: unknown): base is string {
  return typeof base === 'string' && /^(?:\.?\/|(?:\.?\/)?(?:(?!\.{1,2}\/)[\w.~-]+\/)+)$/.test(base);
}

/** CONNECT can proxy hosted settings (plugins 5a.1 (proposed), D-sec3-grant-key). */
export function requiresConnectAllowlist(page: URL, selfHosted?: { base: string }): boolean {
  if (isConnectOrLoopback(page)) return true;
  return page.origin !== SHARED_HOSTED_ORIGIN && !validSelfHostedBase(selfHosted?.base);
}

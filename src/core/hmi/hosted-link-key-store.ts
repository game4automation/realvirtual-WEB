// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * hosted-link-key-store.ts — a link-key deploy opens again after a reload.
 *
 * A link-key deploy (plan-2310) has no password to ask for again: once the gate has scrubbed
 * `#k=` from the address bar, a reload would have nothing left to derive the key from and end on
 * "This link is incomplete". The fragment the gate VERIFIED is therefore kept in sessionStorage,
 * per deploy path: it lives exactly as long as the tab (a new tab needs the full link again), is
 * never sent to a server and is readable only by script of this origin — the same reach the
 * scrubbed fragment has through the Performance navigation entry. Password deploys store nothing:
 * their second factor is asked again.
 *
 * The key may also travel as a QUERY parameter (`?k=` instead of `#k=`): that link is not scrubbed,
 * so bookmarks, the history and a reload keep it. The price is stated in doc-deploy.md: a query is
 * sent to the server with every request of the page, so the key reaches the host's access logs.
 *
 * The whole link-key unlock lives here and is loaded on demand by the gate (`import()`), so it
 * stays off the startup path.
 */

import {
  bytesToBase64Url,
  parseFragmentSecret,
  deriveLinkKey,
  decryptEnvelope,
  PROBE_PLAINTEXT,
} from '../persistence/rv-crypto-utils';
import { setSessionKey } from '../persistence/rv-served-bytes';

const LINK_KEY_STORE_PREFIX = 'rv-hosted-link-key:';

function storeKey(): string {
  return LINK_KEY_STORE_PREFIX + window.location.pathname;
}

/** The fragment an earlier load of this tab verified, or null. */
function readStoredLinkFragment(): Uint8Array | null {
  try {
    const stored = window.sessionStorage.getItem(storeKey());
    return stored ? parseFragmentSecret(`#k=${stored}`) : null;
  } catch {
    return null;
  }
}

/** The key of a `?k=` link: [present in the address, parsed fragment or null when invalid]. */
function readQueryFragment(): [boolean, Uint8Array | null] {
  try {
    const k = new URLSearchParams(window.location.search).get('k');
    return k === null ? [false, null] : [true, parseFragmentSecret(`#k=${k}`)];
  } catch {
    return [true, null];
  }
}

/** Keep a verified fragment for this tab. A blocked storage only means a reload needs the link again. */
function storeLinkFragment(fragment: Uint8Array): void {
  try { window.sessionStorage.setItem(storeKey(), bytesToBase64Url(fragment)); } catch { /* storage blocked */ }
}

/** Drop a stored fragment that no longer opens the deploy (republished with a rotated link). */
function forgetStoredLinkFragment(): void {
  try { window.sessionStorage.removeItem(storeKey()); } catch { /* nothing stored */ }
}

/**
 * Unlock a link-key deploy: derive the key from the fragment, verify the WHOLE probe (later chunks
 * and its fixed plaintext included) and hold the key for this tab. `fromLink` is the fragment of
 * the address (null when absent or invalid); a `?k=` query parameter counts the same and is read
 * here. Without either — a reload of a `#k=` link — the fragment this tab verified earlier is used,
 * but never when the address carried a `k` of its own (`addressHadKey`, or the query): a stored key
 * does not paper over a broken link. Returns null when the deploy is open, else the message of
 * the terminal link error.
 */
export async function openLinkKeyDeploy(
  probe: Uint8Array, salt: Uint8Array, fromLink: Uint8Array | null, addressHadKey: boolean,
): Promise<string | null> {
  const [queryHadKey, fromQuery] = readQueryFragment();
  fromLink ??= fromQuery;
  const fragment = fromLink ?? (addressHadKey || queryHadKey ? null : readStoredLinkFragment());
  if (!fragment) return 'This link is incomplete';
  try {
    const key = await deriveLinkKey(fragment, salt);
    const plain = new TextDecoder().decode(await decryptEnvelope(probe, key));
    if (plain !== PROBE_PLAINTEXT) throw new Error('invalid probe');
    setSessionKey(salt, key);
    storeLinkFragment(fragment);
    return null;
  } catch {
    if (!fromLink) forgetStoredLinkFragment();
    return 'This link is incomplete or no longer valid';
  }
}

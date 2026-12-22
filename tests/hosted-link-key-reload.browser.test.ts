// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// A link-key deploy opens again after a reload: the verified fragment is kept for the tab.
import { afterEach, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/dom';
import { requireHostedPassword, resetFragmentSecretForTests } from '../src/core/hmi/password-gate';
import { clearSessionKeys, getSessionKey } from '../src/core/persistence/rv-served-bytes';
import { analyticsPageLocation } from '../src/core/rv-app-config';
import { bytesToBase64Url, encryptGlbLinkKey, randomBytes, PROBE_PLAINTEXT } from '../src/core/persistence/rv-crypto-utils';

const STORE_KEY = `rv-hosted-link-key:${location.pathname}`;

async function probeFor(fragment: Uint8Array): Promise<{ probe: string; salt: Uint8Array }> {
  const salt = randomBytes(16);
  const env = await encryptGlbLinkKey(new TextEncoder().encode(PROBE_PLAINTEXT), fragment, { salt });
  return { probe: btoa(String.fromCharCode(...new Uint8Array(env))), salt };
}

/** One page load: the gate forgets what it read from the address and the tab holds no key, as
 *  after a reload (module state does not survive one; vi.resetModules() does not re-evaluate
 *  modules in browser mode). */
function reloadPage(): void {
  resetFragmentSecretForTests();
  clearSessionKeys();
}

afterEach(() => {
  sessionStorage.removeItem(STORE_KEY);
  history.replaceState(null, '', location.pathname);
  // The gate's overlay root is left alone: the module keeps its element and mounts into it again.
});

it('a reload without the fragment opens a link-key deploy with the key this tab verified', async () => {
  const fragment = randomBytes(32);
  const { probe, salt } = await probeFor(fragment);
  const cfg = { encryption: { enabled: true, mode: 'link-key' as const, probe } };

  history.replaceState(null, '', `${location.pathname}#k=${bytesToBase64Url(fragment)}`);
  reloadPage();
  await requireHostedPassword(cfg);
  expect(location.hash).toBe('');
  expect(getSessionKey(salt)).not.toBeNull();
  expect(sessionStorage.getItem(STORE_KEY)).toBe(bytesToBase64Url(fragment));

  // Reload: the address bar was scrubbed, the module state and the held key are gone.
  reloadPage();
  expect(getSessionKey(salt)).toBeNull();
  await requireHostedPassword(cfg);
  expect(getSessionKey(salt)).not.toBeNull();
  expect(document.querySelector('#rv-password-gate-root')?.textContent ?? '').toBe('');
});

it('a stored key that no longer opens the deploy is dropped and the link error is shown', async () => {
  sessionStorage.setItem(STORE_KEY, bytesToBase64Url(randomBytes(32)));
  const { probe, salt } = await probeFor(randomBytes(32));
  reloadPage();
  const opened = vi.fn();
  void requireHostedPassword({ encryption: { enabled: true, mode: 'link-key', probe } }).then(opened);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')?.textContent).toContain('no longer valid'));
  expect(opened).not.toHaveBeenCalled();
  expect(getSessionKey(salt)).toBeNull();
  expect(sessionStorage.getItem(STORE_KEY)).toBeNull();
});

it('an address that carries an invalid fragment never falls back to the stored key', async () => {
  const fragment = randomBytes(32);
  const { probe, salt } = await probeFor(fragment);
  sessionStorage.setItem(STORE_KEY, bytesToBase64Url(fragment));
  history.replaceState(null, '', `${location.pathname}#k=${bytesToBase64Url(randomBytes(31))}`);
  reloadPage();
  const opened = vi.fn();
  void requireHostedPassword({ encryption: { enabled: true, mode: 'link-key', probe } }).then(opened);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')?.textContent).toContain('This link is incomplete'));
  expect(opened).not.toHaveBeenCalled();
  expect(getSessionKey(salt)).toBeNull();
});

it('a ?k= link opens a link-key deploy and keeps its key in the address for bookmarks and reloads', async () => {
  const fragment = randomBytes(32);
  const { probe, salt } = await probeFor(fragment);
  const cfg = { encryption: { enabled: true, mode: 'link-key' as const, probe } };
  const search = `?doc=test-document&k=${bytesToBase64Url(fragment)}`;

  history.replaceState(null, '', `${location.pathname}${search}`);
  reloadPage();
  await requireHostedPassword(cfg);
  expect(getSessionKey(salt)).not.toBeNull();
  expect(location.search).toBe(search);

  // Reload: the address still carries the key, nothing else is needed.
  sessionStorage.removeItem(STORE_KEY);
  reloadPage();
  await requireHostedPassword(cfg);
  expect(getSessionKey(salt)).not.toBeNull();
});

it('an invalid ?k= never falls back to the stored key', async () => {
  const fragment = randomBytes(32);
  const { probe, salt } = await probeFor(fragment);
  sessionStorage.setItem(STORE_KEY, bytesToBase64Url(fragment));
  history.replaceState(null, '', `${location.pathname}?k=${bytesToBase64Url(randomBytes(31))}`);
  reloadPage();
  const opened = vi.fn();
  void requireHostedPassword({ encryption: { enabled: true, mode: 'link-key', probe } }).then(opened);
  await waitFor(() => expect(document.querySelector('#rv-password-gate-root')?.textContent).toContain('This link is incomplete'));
  expect(opened).not.toHaveBeenCalled();
  expect(getSessionKey(salt)).toBeNull();
});

it('analytics never sees the key of a ?k= link', () => {
  expect(analyticsPageLocation('https://host/abc/?doc=d1&k=secret-key&pw=secret#view=1')).toBe('https://host/abc/?doc=d1');
  expect(analyticsPageLocation('https://host/abc/?k=secret-key')).toBe('https://host/abc/');
});

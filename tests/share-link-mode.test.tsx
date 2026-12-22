// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { configureShareApi, SHARE_EMAIL_KEY, SHARE_DRAFT_KEY } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import * as shareUpload from '../src/core/share/rv-share-upload';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

vi.mock('../src/core/share/rv-share-upload', { spy: true });

let restore: () => void;
let clipboardDescriptor: PropertyDescriptor | undefined;
const writeText = vi.fn<(text: string) => Promise<void>>();
beforeEach(() => {
  clearShareConsent();
  localStorage.removeItem(SHARE_DRAFT_KEY); localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  const stub = new ShareBackendStub({ altchaTestMode: true });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
  vi.mocked(shareUpload.uploadSharedGlb).mockReset();
  clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});
afterEach(() => {
  cleanup(); restore(); vi.restoreAllMocks(); clearShareConsent();
  localStorage.removeItem(SHARE_DRAFT_KEY); localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

async function createLink() {
  render(<ShareDialog open onClose={() => {}} getBytes={() => shareGlbBytes()} />);
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  fireEvent.click(screen.getByTestId('share-terms'));
  await waitFor(() => expect((screen.getByTestId('share-submit') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByTestId('share-submit'));
  return await screen.findByTestId('share-link', undefined, { timeout: 30_000 }) as HTMLInputElement;
}

/** plan-2327: the shown (complete) link is the viewer link plus `#k=…&pw=…`. */
function expectEncryptedLink(value: string, viewerLink: string): void {
  expect(value.startsWith(`${viewerLink}#k=`)).toBe(true);
  const fragment = new URLSearchParams(value.slice(value.indexOf('#') + 1));
  expect([...fragment.keys()]).toEqual(['k', 'pw']);
}

describe('Uploaded share links', () => {
  it('has no recipient mode choice and uses the stored server link without mode', async () => {
    const field = await createLink();
    expect(screen.queryByTestId('share-mode-viewer')).toBeNull();
    expect(screen.queryByTestId('share-mode-commissioning')).toBeNull();
    const url = new URL(field.value);
    expect(url.origin + url.pathname).toBe('https://web.realvirtual.io/demo/');
    expect([...url.searchParams.keys()]).toEqual(['glb']);
    expect(url.searchParams.get('mode')).toBeNull();
    expect(url.searchParams.get('glb')).toMatch(/^s:/);
    const viewerLink = field.value.slice(0, field.value.indexOf('#'));
    expectEncryptedLink(field.value, viewerLink);
    // My shared links keeps the server URL only, never the opening secrets.
    expect(shareUpload.loadMyShares()).toMatchObject([{ url: viewerLink }]);
  });

  it.each([
    'https://web.realvirtual.io/demo/?glb=s:abc',
    'https://web.realvirtual.io/demo/?glb=s%3Aabc',
  ])('shows and copies the exact server URL from localhost: %s', async url => {
    vi.mocked(shareUpload.uploadSharedGlb).mockResolvedValue({
      id: 'abc', url, expiresAt: '2030-01-01T00:00:00.000Z', deleteKey: 'delete-key',
    });
    // Chromium owns window.location; use the browser runner's local origin.
    expect(location.hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const shown = (await createLink()).value;
    expectEncryptedLink(shown, url);
    fireEvent.click(screen.getByTestId('share-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(shown));
  });

  it.each([
    'http://web.realvirtual.io/demo/?glb=s:abc',
    'https://web.realvirtual.io/demo/?glb=s:another-id',
    '/demo/?glb=s:abc',
    '//web.realvirtual.io/demo/?glb=s:abc',
    'not a URL',
    'https://web.realvirtual.io/demo/',
  ])('falls back to the public demo for an invalid server URL: %s', async url => {
    vi.mocked(shareUpload.uploadSharedGlb).mockResolvedValue({
      id: 'abc', url, expiresAt: '2030-01-01T00:00:00.000Z', deleteKey: 'delete-key',
    });
    const fallback = 'https://web.realvirtual.io/demo/?glb=s:abc';
    const shown = (await createLink()).value;
    expectEncryptedLink(shown, fallback);
    fireEvent.click(screen.getByTestId('share-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(shown));
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareDraft, configureShareApi, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { decryptModelData, initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate';
import { isEncryptedEnvelope, parseEnvelopeHeader } from '../src/core/persistence/rv-crypto-utils';
import { defaultSceneExtras, parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { openShareBundle } from '../src/core/share/rv-share-bundle';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { containerBytes } from './helpers/share-container';
import { shareGlbBytes } from './helpers/share-glb-fixture';

const initial = location.href;
const copy = vi.fn(async (_text: string) => {});
let previous: PropertyDescriptor | undefined;
let restore: () => void;
let uploaded: ArrayBuffer;
const field = (id: string) => (screen.getByTestId(id) as HTMLInputElement).value;
const warning = 'Open link: the export lock only hides buttons; anyone with this link can fetch the file.';

beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.receiverChoice', 'share.placements', 'share.modeLock', 'share.largeEnvelope']);
  previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  clearShareConsent();
  const api = new ShareBackendStub({ altchaTestMode: true });
  uploaded = new ArrayBuffer(0);
  restore = configureShareApi({ baseUrl: api.apiBase, fetchImpl: async (url, init) => {
    if (init?.method === 'PUT') {
      uploaded = init.body instanceof Blob ? await init.body.arrayBuffer() : init.body as ArrayBuffer;
    }
    return api.fetch(url, init);
  } });
});

afterEach(() => {
  cleanup(); restore(); clearShareDraft(); clearShareConsent(); vi.unstubAllGlobals();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  if (previous) Object.defineProperty(navigator, 'clipboard', previous);
  else Reflect.deleteProperty(navigator, 'clipboard');
  copy.mockClear(); resetFragmentSecretForTests(); history.replaceState(history.state, '', initial);
});

async function submit() {
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  fireEvent.click(screen.getByTestId('share-terms'));
  const button = screen.getByTestId('share-submit') as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  await screen.findByTestId('share-done', undefined, { timeout: 30_000 });
  return new URL(field('share-link'));
}

it('keeps the existing password-only dialog with the gate closed', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  render(<ShareDialog open onClose={() => {}} getBytes={() => shareGlbBytes()} />);
  expect(screen.queryByRole('radiogroup')).toBeNull();
  const url = await submit();
  expect(url.hash).toContain('&pw=');
  expect((await parseEnvelopeHeader(uploaded)).kdf).toBe(0);
  expect(field('share-password')).toBeTruthy();
}, 60_000);

for (const bundle of [false, true]) {
  it.each(['password', 'link-key', 'open'])((bundle ? 'package' : 'single GLB') + ' uses %s transport only', async kind => {
    const bytes = bundle ? await containerBytes() : shareGlbBytes({ scenes: [{ extras: { realvirtual: {} } }] });
    render(<ShareDialog open onClose={() => {}} suggestedName="Station" level="assembly" getBytes={() => bytes} />);
    expect(screen.getByRole('radiogroup', { name: 'Security' })).toBeTruthy();
    expect((screen.getByRole('radio', { name: /Link \+ password/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('Safest: link and password travel separately. After a reload, open the original link again.')).toBeTruthy();
    expect(screen.getByText('The key is part of the link: anyone who has the link can open the model. Works as a bookmark.')).toBeTruthy();
    expect(screen.getByText('Not encrypted: stored readable on our server; anyone with the link can open and download it. Works as a bookmark.')).toBeTruthy();
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Commissioning' }));
    if (kind === 'open') fireEvent.click(screen.getByRole('radio', { name: /^Open link/ }));
    if (kind === 'link-key') fireEvent.click(screen.getByRole('radio', { name: /^Link with key/ }));
    expect(!!screen.queryByText(warning)).toBe(kind === 'open');
    expect(!!screen.queryByTestId('share-encryption-note')).toBe(kind !== 'open');
    const link = await submit();
    expect(link.searchParams.get('glb')).toMatch(/^s:/);
    expect(link.hash).not.toContain('pw=');
    fireEvent.click(screen.getByTestId('share-copy'));
    expect(copy).toHaveBeenCalledWith(link.href);
    const combined = screen.queryByRole('button', { name: 'Copy link with password' });
    expect(!!combined).toBe(kind === 'password');
    expect(!!screen.queryByTestId('share-password')).toBe(kind === 'password');

    let plain = uploaded;
    if (kind === 'open') {
      expect(link.hash).toBe('');
      expect(isEncryptedEnvelope(uploaded)).toBe(false);
    } else {
      expect(link.hash).toMatch(/^#k=[A-Za-z0-9_-]+$/);
      expect((await parseEnvelopeHeader(uploaded)).kdf).toBe(kind === 'password' ? 0 : 1);
      let hash = link.hash;
      if (combined) {
        fireEvent.click(combined);
        hash += '&pw=' + encodeURIComponent(field('share-password'));
        expect(copy).toHaveBeenLastCalledWith(link.href.split('#')[0] + hash);
      }
      location.hash = hash;
      initFragmentSecret();
      expect(location.hash).toBe('');
      plain = await decryptModelData(uploaded, { cancellable: true });
      expect(location.hash).toBe(kind === 'password' ? '' : link.hash);
      expect(document.querySelector('#rv-password-gate-root')).toBeNull();
    }
    const meta = bundle ? (await openShareBundle(plain)).manifest.shareMeta
      : defaultSceneExtras(parseGlbChunks(plain).json)?.rv_share;
    expect(meta).toMatchObject({ name: 'Station', mode: 'commissioning' });
    expect(meta).toHaveProperty('level', 'assembly');
  }, 60_000);
}

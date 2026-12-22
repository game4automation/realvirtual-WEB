// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2327 §9.3 — the share dialog encrypts before it uploads, against the
 * contract stub (tests/helpers/rv-share-backend-stub.ts).
 *
 * The encryptor is the real one; the mock below only adds two test levers
 * (fail, hold) around it. There is no seam in the dialog itself: a plaintext
 * fallback would need one, and F1 forbids it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareDialog, SHARE_KEY_NOTE } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { clearShareDraft, configureShareApi, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { base64UrlToBytes, decryptGlb, isEncryptedEnvelope } from '../src/core/persistence/rv-crypto-utils';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { RV_SHARE_KEY } from '../src/core/share/rv-share-meta';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

const lever = vi.hoisted(() => ({
  fail: false,
  hold: null as Promise<void> | null,
  started: 0,
}));

vi.mock('../src/core/share/rv-share-encrypt', async importOriginal => {
  const real = await importOriginal<typeof import('../src/core/share/rv-share-encrypt')>();
  return {
    ...real,
    encryptShareGlb: async (...args: Parameters<typeof real.encryptShareGlb>) => {
      lever.started++;
      if (lever.fail) throw new Error('simulated WebCrypto failure');
      if (lever.hold) await lever.hold;
      return real.encryptShareGlb(...args);
    },
  };
});

interface Captured { method: string; url: string; body?: ArrayBuffer }

let restore: (() => void) | undefined;
let captured: Captured[] = [];

beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  lever.fail = false; lever.hold = null; lever.started = 0;
  captured = [];
});
afterEach(() => {
  vi.unstubAllGlobals(); cleanup(); clearShareDraft(); clearShareConsent();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  restore?.(); restore = undefined;
});

/** The stub behind a recorder; `holdPut` keeps the n-th PUT (1-based) until released. */
function setup(options: ConstructorParameters<typeof ShareBackendStub>[0] = {}, holdPut?: { nth: number; gate: Promise<void> }) {
  const stub = new ShareBackendStub({ altchaTestMode: true, ...options });
  let puts = 0;
  restore = configureShareApi({
    baseUrl: stub.apiBase,
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body instanceof ArrayBuffer ? init.body.slice(0) : undefined;
      captured.push({ method, url, ...(body ? { body } : {}) });
      if (method === 'PUT' && holdPut && ++puts === holdPut.nth) await holdPut.gate;
      return stub.fetch(input, init);
    },
  });
  return stub;
}

const posts = () => captured.filter(r => r.method === 'POST' && r.url.endsWith('/uploads'));
const puts = () => captured.filter(r => r.method === 'PUT');
const submit = () => screen.getByTestId('share-submit') as HTMLButtonElement;
const field = (id: string) => (screen.getByTestId(id) as HTMLInputElement).value;

function dialog(props: Partial<Parameters<typeof ShareDialog>[0]> = {}) {
  return createElement(ShareDialog, {
    open: true, onClose: () => {}, getBytes: () => shareGlbBytes({ nodes: [{ name: 'Encrypted part' }] }),
    suggestedName: 'Cell', ...props,
  });
}

async function fillForm() {
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  fireEvent.click(screen.getByTestId('share-terms'));
  await waitFor(() => expect(submit().disabled).toBe(false));
}

function secretsOf(complete: string): { k: string; pw: string } {
  const params = new URLSearchParams(new URL(complete).hash.slice(1));
  return { k: params.get('k')!, pw: params.get('pw')! };
}

describe('plan-2327 9.3 share dialog encrypts before uploading', () => {
  it('uploads an RVE1 envelope and shows the complete link, the separate link and the password', async () => {
    const stub = setup();
    render(dialog());
    expect(screen.getByTestId('share-encryption-note').textContent)
      .toBe('End-to-end encryptedThe key is created in your browser and never sent to us.');
    await fillForm();
    fireEvent.click(submit());
    await screen.findByTestId('share-done', undefined, { timeout: 30_000 });

    expect(puts()).toHaveLength(1);
    const envelope = puts()[0]!.body!;
    expect(new TextDecoder().decode(new Uint8Array(envelope, 0, 4))).toBe('RVE1');
    expect(isEncryptedEnvelope(envelope)).toBe(true);

    const id = stub.lastCreatedId()!;
    const complete = field('share-link');
    const separate = field('share-link-separate');
    const password = field('share-password');
    expect(complete).toBe(`https://web.realvirtual.io/demo/?glb=s:${id}#k=${encodeURIComponent(secretsOf(complete).k)}&pw=${encodeURIComponent(password)}`);
    expect(separate).toBe(complete.slice(0, complete.indexOf('&pw=')));
    expect(separate).not.toContain('pw=');
    expect(password).toMatch(/^[A-HJKMNP-Z2-9]{4}(-[A-HJKMNP-Z2-9]{4}){3}$/);
    expect(screen.getByTestId('share-copy')).toBeTruthy();
    expect(screen.getByTestId('share-copy-link')).toBeTruthy();
    expect(screen.getByTestId('share-copy-password')).toBeTruthy();
    expect(screen.getByText('or send separately')).toBeTruthy();
    const note = screen.getByTestId('share-key-note').textContent ?? '';
    expect(note).toContain(SHARE_KEY_NOTE);
    expect(note).toMatch(/Expires: \d{1,2} [A-Z][a-z]{2,3} \d{4}\./);

    // The ciphertext is exactly the stamped GLB (stamped once, with the typed metadata).
    const { k, pw } = secretsOf(complete);
    const plain = await decryptGlb(envelope, pw, base64UrlToBytes(k));
    const json = parseGlbChunks(plain).json as { asset?: { generator?: string }; nodes?: unknown; scenes?: { extras?: Record<string, unknown> }[] };
    expect(json.asset?.generator).toBe(`realvirtual WEB ${__RV_VERSION__}`);
    expect(json.nodes).toEqual([{ name: 'Encrypted part' }]);
    expect(JSON.stringify(json)).toContain(RV_SHARE_KEY);
    expect(lever.started).toBe(1);
  }, 60_000);

  it('uploads nothing and says so when the encryption fails', async () => {
    setup();
    lever.fail = true;
    render(dialog());
    await fillForm();
    fireEvent.click(submit());
    expect((await screen.findByTestId('share-error')).textContent)
      .toBe('The model could not be encrypted, so nothing was uploaded. Please try again.');
    expect(posts()).toHaveLength(0);
    expect(puts()).toHaveLength(0);
    expect(captured.some(r => r.url.endsWith('/challenge'))).toBe(false);
    expect(screen.queryByTestId('share-done')).toBeNull();
    expect(screen.getByTestId('share-submit')).toBeTruthy();
  }, 30_000);

  it('refuses a payload over the budget before encrypting and names the limit', async () => {
    setup({ maxFileBytes: 4096 });
    // JSON padding is stripped by stamping; model content survives the rebuild.
    render(dialog({ getBytes: () => shareGlbBytes({ nodes: [{ name: 'x'.repeat(8192) }] }) }));
    await fillForm();
    expect(screen.getByTestId('share-limits').textContent).toBe('Maximum file size: 4 KB.');
    fireEvent.click(submit());
    const text = (await screen.findByTestId('share-error')).textContent ?? '';
    expect(text).toContain('the limit is 4 KB');
    expect(posts()).toHaveLength(0);
    expect(lever.started).toBe(0);
  }, 30_000);

  it('blocks Create link early when the announced size exceeds the receiver budget', async () => {
    setup(); // server 700 MiB, receiver 250 MiB: the envelope budget is 250 MiB
    render(dialog({ sizeBytes: 300 * 1024 * 1024 }));
    await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toBe('Maximum file size: 250.0 MB.'));
    fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
    fireEvent.click(screen.getByTestId('share-terms'));
    expect(screen.getByTestId('share-too-large').textContent).toContain('the limit is 250.0 MB');
    expect(submit().disabled).toBe(true);
    fireEvent.click(submit());
    expect(posts()).toHaveLength(0);
  }, 30_000);

  it('closing during encryption uploads nothing, and reopening shows an empty form', async () => {
    let release!: () => void;
    lever.hold = new Promise<void>(resolve => { release = resolve; });
    setup();
    const ui = render(dialog());
    await fillForm();
    fireEvent.click(submit());
    await screen.findByTestId('share-uploading');
    await waitFor(() => expect(lever.started).toBe(1));
    fireEvent.click(screen.getByTestId('share-close'));
    ui.rerender(dialog({ open: false }));
    await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 1500)); });
    expect(posts()).toHaveLength(0);
    expect(puts()).toHaveLength(0);

    ui.rerender(dialog({ open: true }));
    await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
    expect(screen.queryByTestId('share-done')).toBeNull();
    expect(screen.queryByTestId('share-uploading')).toBeNull();
    expect(screen.queryByTestId('share-link')).toBeNull();
    expect(screen.queryByTestId('share-password')).toBeNull();
    expect(screen.getByTestId('share-submit')).toBeTruthy();
  }, 30_000);

  it('cancel during encryption returns to the form without an upload or an error', async () => {
    let release!: () => void;
    lever.hold = new Promise<void>(resolve => { release = resolve; });
    setup();
    render(dialog());
    await fillForm();
    fireEvent.click(submit());
    await screen.findByTestId('share-uploading');
    expect(screen.getByTestId('share-progress-label').textContent).toMatch(/^(Preparing the model…|Encrypting…)/);
    fireEvent.click(screen.getByTestId('share-cancel'));
    expect(screen.getByTestId('share-submit')).toBeTruthy();
    await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 1500)); });
    expect(posts()).toHaveLength(0);
    expect(screen.queryByTestId('share-error')).toBeNull();
    expect(screen.queryByTestId('share-done')).toBeNull();
  }, 30_000);

  it('discards the late upload result of an older generation', async () => {
    let releasePut!: () => void;
    const gate = new Promise<void>(resolve => { releasePut = resolve; });
    const stub = setup({}, { nth: 1, gate });
    render(dialog());
    await fillForm();

    // Run 1 hangs in its PUT; the user cancels and starts again.
    fireEvent.click(submit());
    await waitFor(() => expect(puts()).toHaveLength(1), { timeout: 30_000 });
    const firstId = stub.lastCreatedId()!;
    fireEvent.click(screen.getByTestId('share-cancel'));
    await waitFor(() => expect(submit().disabled).toBe(false));

    // Run 2 completes and is shown.
    fireEvent.click(submit());
    await screen.findByTestId('share-done', undefined, { timeout: 30_000 });
    const secondId = stub.lastCreatedId()!;
    expect(secondId).not.toBe(firstId);
    const shown = field('share-link');
    expect(shown).toContain(`s:${secondId}#k=`);

    // Run 1 finishes late: nothing it resolves to may replace what is shown.
    await act(async () => { releasePut(); await new Promise(resolve => setTimeout(resolve, 1000)); });
    expect(field('share-link')).toBe(shown);
    expect(field('share-link')).not.toContain(`s:${firstId}`);
    expect(screen.queryByTestId('share-error')).toBeNull();
  }, 60_000);
});

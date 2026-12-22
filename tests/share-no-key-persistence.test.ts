// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2327 §9.5 / F5 — the opening secrets of a share (`k`, `pw`) never reach
 * an app store: not "My shared links", not the draft, not Problems, not the
 * log buffer or the console; the dialog forgets them on close, and the
 * diagnostics redaction removes both from any text.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { clearShareDraft, configureShareApi, SHARE_DRAFT_KEY, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { loadMyShares, MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { clearLogBuffer, getLogBuffer } from '../src/core/engine/rv-debug';
import { redactDiagnosticsText, redactUrl } from '../src/core/diagnostics/rv-diagnostics-redact';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup(); clearShareDraft(); clearShareConsent(); vi.restoreAllMocks();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  restore?.(); restore = undefined;
});

function storageDump(storage: Storage): string {
  const out: Record<string, string | null> = {};
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)!;
    out[key] = storage.getItem(key);
  }
  return JSON.stringify(out);
}

function expectFree(haystack: string, secrets: string[], where: string): void {
  for (const secret of secrets) expect(haystack.includes(secret), `${where} contains a share secret`).toBe(false);
}

describe('plan-2327 9.5 share secrets are never persisted', () => {
  it('keeps k and pw out of storage, Problems, logs and the console, and forgets them on close', async () => {
    const stub = new ShareBackendStub({ altchaTestMode: true });
    restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: stub.fetch });
    clearAllProblems();
    clearLogBuffer();
    const consoleCalls: unknown[][] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      const original = console[level].bind(console);
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); original(...args); });
    }

    const onClose = vi.fn();
    const ui = render(createElement(ShareDialog, { open: true, onClose, getBytes: () => shareGlbBytes(), suggestedName: 'Cell' }));
    await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
    fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
    fireEvent.click(screen.getByTestId('share-terms'));
    await waitFor(() => expect((screen.getByTestId('share-submit') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('share-submit'));
    await screen.findByTestId('share-done', undefined, { timeout: 30_000 });

    const complete = (screen.getByTestId('share-link') as HTMLInputElement).value;
    const params = new URLSearchParams(new URL(complete).hash.slice(1));
    const k = params.get('k')!;
    const pw = params.get('pw')!;
    expect(k.length).toBeGreaterThan(20);
    expect(pw).toMatch(/^[A-Z2-9]{4}-/);
    const secrets = [k, pw, encodeURIComponent(k), encodeURIComponent(pw)];

    // My shared links: the opaque viewer URL and the deletion key, never the fragment.
    const mine = loadMyShares();
    expect(mine).toHaveLength(1);
    expect(mine[0]!.url).not.toContain('#');
    expectFree(localStorage.getItem(MY_SHARES_KEY) ?? '', secrets, 'MY_SHARES_KEY');
    // Draft: cleared after a successful share, and never held more than the name.
    expectFree(localStorage.getItem(SHARE_DRAFT_KEY) ?? '', secrets, 'share draft');
    expectFree(storageDump(localStorage), secrets, 'localStorage');
    expectFree(storageDump(sessionStorage), secrets, 'sessionStorage');
    expectFree(JSON.stringify(getProblems()), secrets, 'Problems');
    expectFree(JSON.stringify(getLogBuffer()), secrets, 'log buffer');
    expectFree(consoleCalls.map(args => args.map(a => {
      try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); }
    }).join(' ')).join('\n'), secrets, 'console');
    // Nothing secret travelled to the share API either (only the ciphertext and its hash).
    expectFree(stub.requests.map(r => `${r.url} ${r.body ?? ''} ${JSON.stringify(r.headers)}`).join('\n'), secrets, 'API requests');

    // Close: the dialog drops link and password; reopening shows the empty form.
    fireEvent.click(screen.getByTestId('share-close'));
    expect(onClose).toHaveBeenCalledOnce();
    ui.rerender(createElement(ShareDialog, { open: false, onClose, getBytes: () => shareGlbBytes() }));
    ui.rerender(createElement(ShareDialog, { open: true, onClose, getBytes: () => shareGlbBytes() }));
    await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
    expect(screen.queryByTestId('share-link')).toBeNull();
    expect(screen.queryByTestId('share-password')).toBeNull();
    const inputs = [...document.querySelectorAll('input')].map(input => input.value).join('\n');
    expectFree(`${document.body.textContent ?? ''}\n${inputs}`, secrets, 'reopened dialog');
  }, 60_000);

  it('redacts #k= and pw= in diagnostics text, in either order, and drops the fragment of a URL', () => {
    const k = 'q3VYbQ1n2t8sB7kQ9xLmA0pZr4u6wE5yTgHjK1cVbN0';
    const pw = 'K7QM-X2PD-9RTF-WHNC';
    for (const text of [
      `opened https://web.realvirtual.io/demo/?glb=s:abc#k=${k}&pw=${pw} now`,
      `https://web.realvirtual.io/demo/?glb=s:abc#pw=${pw}&k=${k}`,
      `{"link":"https://web.realvirtual.io/demo/?glb=s:abc#k=${k}&pw=${pw}","pw":"${pw}"}`,
    ]) {
      const out = redactDiagnosticsText(text);
      expect(out).not.toContain(k);
      expect(out).not.toContain(pw);
      expect(out).toContain('glb=s:abc');
    }
    const url = redactUrl(`https://web.realvirtual.io/demo/?glb=s:abc&pw=${pw}#k=${k}&pw=${pw}`);
    expect(url).not.toContain(k);
    expect(url).not.toContain(pw);
    expect(url).not.toContain('#');
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SharedGlbInfoCard } from '../src/core/share/SharedGlbInfoCard';
import { SharedGlbInfoCardHost } from '../src/core/share/share-plugin';
import { buildSharedGlbInfo, type SharedGlbInfo } from '../src/core/share/rv-share-meta';
import { activateContext, deactivateContext, RECEIVER_CONTEXT } from '../src/core/hmi/ui-context-store';
import { beginSharedGlbLoad, failSharedGlb, clearSharedGlb, getSharedGlbSnapshot, setSharedGlb } from '../src/core/share/rv-share-store';
import { markPackageOrigins } from '../src/core/share/rv-share-package-origins';
import { configureShareApi, reportShare } from '../src/core/share/rv-share-session';
import {
  SHARE_CONTACT_URL, SHARE_CTA_URL, SHARE_REPORT_REASONS, SHARE_TERMS_URL, shareHttpsUrl,
} from '../src/core/share/rv-share-links';

const MODEL_URL = 'https://files.example.org/cell.glb';
const payload = { bytes: new Uint8Array([1, 2, 3]).buffer, finalUrl: MODEL_URL, contentType: null };
const demoText = 'Free demo share - not for commercial use. No support, no guarantee of availability. For commercial sharing, contact realvirtual.';
const info = (extra: Partial<SharedGlbInfo> = {}): SharedGlbInfo => ({
  ...buildSharedGlbInfo({ url: MODEL_URL }), ...extra,
});
let restoreApi: (() => void) | undefined;

afterEach(() => {
  cleanup();
  deactivateContext(RECEIVER_CONTEXT);
  clearSharedGlb();
  restoreApi?.();
  restoreApi = undefined;
  vi.restoreAllMocks();
});

describe('Receiver info card (plan-2250 9.6)', () => {
  it.each([false, true])('keeps receiver details closed without dropping the share (encrypted=%s)', encrypted => {
    beginSharedGlbLoad();
    render(<SharedGlbInfoCardHost />);
    expect(screen.queryByTestId('shared-glb-info-card')).toBeNull();
    const shared = info({ encrypted });
    act(() => {
      activateContext(RECEIVER_CONTEXT);
      setSharedGlb(shared, payload);
    });
    expect(screen.queryByTestId('shared-glb-info-card')).toBeNull();
    expect(getSharedGlbSnapshot().info).toBe(shared);
    act(() => deactivateContext(RECEIVER_CONTEXT));
    expect(screen.queryByTestId('shared-glb-info-card')).toBeNull();
    act(() => activateContext(RECEIVER_CONTEXT));
    act(() => { failSharedGlb('This link has expired.'); });
    expect(screen.getByTestId('shared-glb-error').textContent).toBe('This link has expired.');
  });

  it('shows branding and an HTTPS CTA in a new tab with noopener', () => {
    render(<SharedGlbInfoCard info={info()} />);
    expect(screen.getByTestId('shared-glb-branding').textContent).toContain('Made with realvirtual');
    const cta = screen.getByTestId('shared-glb-cta');
    expect(cta.textContent).toBe('Share your own model - free');
    expect(cta.getAttribute('href')).toBe(SHARE_CTA_URL);
    expect(new URL(cta.getAttribute('href')!).protocol).toBe('https:');
    expect(cta.getAttribute('target')).toBe('_blank');
    expect(cta.getAttribute('rel')?.split(/\s+/)).toContain('noopener');
  });

  it.each([false, true])('keeps the complete demo notice visible (compact=%s)', compact => {
    render(<SharedGlbInfoCard info={info()} compact={compact} />);
    const notice = screen.getByTestId('shared-glb-demo-notice');
    expect(notice.textContent).toBe(demoText);
    expect(getComputedStyle(notice).visibility).toBe('visible');
    const contact = screen.getByRole('link', { name: 'contact realvirtual' });
    expect(contact.getAttribute('href')).toBe(SHARE_CONTACT_URL);
    expect(contact.getAttribute('target')).toBe('_blank');
    expect(contact.getAttribute('rel')?.split(/\s+/)).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
    expect(notice.querySelector('button')).toBeNull();
  });

  it.each([
    { compact: false, shareId: undefined },
    { compact: true, shareId: undefined },
    { compact: false, shareId: 'demo-share' },
    { compact: true, shareId: 'demo-share' },
  ])('retains the notice in the collapsed glass card (compact=$compact, shareId=$shareId)', ({ compact, shareId }) => {
    const sharedInfo = info({ shareId });
    setSharedGlb(sharedInfo, payload);
    render(<SharedGlbInfoCardHost compact={compact} viewportLeft={64} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    const card = screen.getByTestId('shared-glb-info-card');
    expect(screen.queryByTestId('shared-glb-demo-strip')).toBeNull();
    const summary = screen.getByRole('button', { name: 'Show shared model details' });
    expect(screen.getByTestId('shared-glb-demo-notice').textContent).toBe('Shared model · Demo — not for commercial use');
    expect(getComputedStyle(card).visibility).toBe('visible');
    expect(getComputedStyle(summary).whiteSpace).toBe('nowrap');
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(getSharedGlbSnapshot().info).toBe(sharedInfo);
    fireEvent.click(summary);
    expect(screen.getByTestId('shared-glb-demo-notice').textContent).toBe(demoText);
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    act(() => { clearSharedGlb(); });
    expect(screen.queryByTestId('shared-glb-demo-notice')).toBeNull();
  });

  it('keeps commercial shares reopenable without a demo notice', () => {
    const sharedInfo = info({ tier: 'commercial' });
    setSharedGlb(sharedInfo, payload);
    render(<SharedGlbInfoCardHost />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByTestId('shared-glb-summary').textContent).toBe('Shared model');
    expect(screen.queryByTestId('shared-glb-demo-notice')).toBeNull();
    expect(getSharedGlbSnapshot().info).toBe(sharedInfo);
    fireEvent.click(screen.getByRole('button', { name: 'Show shared model details' }));
    expect(screen.getByTestId('shared-glb-info-card').textContent).toContain(sharedInfo.name);
  });

  it.each([false, true])('clears the search, bottom chrome and evaluation badge (compact=%s)', compact => {
    // The badge can wrap onto two lines on a narrow phone. Reserve its full height.
    const view = render(<>
      <a id="rv-demo-notice" style={{ position: 'fixed', bottom: compact ? 112 : 38, right: 12, height: 50 }}>
        Evaluation – not for commercial use · Terms
      </a>
      <SharedGlbInfoCard info={info()} compact={compact} viewportLeft={64} />
    </>);
    const card = screen.getByTestId('shared-glb-info-card');
    const badge = view.container.querySelector('#rv-demo-notice')!;
    expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(badge.getBoundingClientRect().top - 4);
    expect(parseFloat(getComputedStyle(card).bottom)).toBeGreaterThanOrEqual(compact ? 176 : 90);
    expect(getComputedStyle(card).boxShadow).toBe('none');
  });

  it('shows a new card when another share replaces a dismissed share', () => {
    setSharedGlb(info(), payload);
    render(<SharedGlbInfoCardHost />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    act(() => { setSharedGlb(info({ name: 'Another model' }), payload); });
    expect(screen.getByTestId('shared-glb-info-card').textContent).toContain('Another model');
    expect(screen.queryByTestId('shared-glb-summary')).toBeNull();
    expect(screen.queryByTestId('shared-glb-demo-strip')).toBeNull();
  });

  it.each([undefined, 'hosted-share'])('hides receiver escalation actions even when callbacks are provided (shareId=%s)', shareId => {
    render(<SharedGlbInfoCard info={info({ shareId })} onOpenInApp={vi.fn()} onAddToLibrary={vi.fn()} />);
    expect(screen.queryByTestId('shared-glb-open-in-app')).toBeNull();
    expect(screen.queryByTestId('shared-glb-bookmark')).toBeNull();
  });

  it.each([undefined, 'hosted-share'])('host hides escalation actions for own URLs and hosted receivers (shareId=%s)', shareId => {
    setSharedGlb(info({ shareId }), payload);
    render(<SharedGlbInfoCardHost />);
    expect(screen.queryByTestId('shared-glb-open-in-app')).toBeNull();
    expect(screen.queryByTestId('shared-glb-bookmark')).toBeNull();
  });

  it('plan-2810 F11: lists the placed assets of a package with origin and licence, opened on click', async () => {
    const embeddedOrigins = [
      { assetId: 'Agilus', sha256: 'a'.repeat(64), url: 'Agilus — project asset' },
      { assetId: 'EGH 80', sha256: 'b'.repeat(64), url: 'EGH 80 — library · realvirtual-library-1.0 · Schunk' },
    ];
    render(<SharedGlbInfoCard info={info({ embeddedOrigins: markPackageOrigins(embeddedOrigins) })} />);
    const toggle = await screen.findByTestId('shared-glb-assets-toggle');
    expect(toggle.textContent).toBe('contains 2 placed assets ▾');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('shared-glb-assets')).toBeNull();
    fireEvent.click(toggle);
    const list = screen.getByTestId('shared-glb-assets');
    expect([...list.querySelectorAll('li')].map(li => li.textContent)).toEqual(embeddedOrigins.map(o => o.url));
    expect(list.textContent).toContain('View and run only: saving a shared model with placed assets is not available.');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(screen.queryByTestId('shared-glb-assets')).toBeNull();
  });

  it('plan-2810 A18: a single-file share with flatten provenance keeps its embedded-asset line, without the package note', async () => {
    const embeddedOrigins = [{ assetId: 'Gripper', sha256: 'c'.repeat(64), url: 'https://lib.example/gripper.glb' }];
    render(<SharedGlbInfoCard info={info({ embeddedOrigins })} />);
    const line = await screen.findByTestId('shared-glb-embedded');
    expect(line.textContent).toBe('contains 1 embedded asset');
    expect(screen.queryByTestId('shared-glb-assets-toggle')).toBeNull();
    expect(screen.getByTestId('shared-glb-info-card').textContent).not.toContain('View and run only');
  });

  it('shows no asset line for a share without placed assets', () => {
    render(<SharedGlbInfoCard info={info()} />);
    expect(screen.queryByTestId('shared-glb-assets-toggle')).toBeNull();
  });

  it('uses policy flags for demo notice, branding and follow-up actions', () => {
    render(<SharedGlbInfoCard info={info({ tier: 'commercial' })} onOpenInApp={vi.fn()} onAddToLibrary={vi.fn()} />);
    expect(screen.queryByTestId('shared-glb-demo-notice')).toBeNull();
    expect(screen.queryByTestId('shared-glb-branding')).toBeNull();
    expect(screen.queryByTestId('shared-glb-cta')).toBeNull();
    expect(screen.getByTestId('shared-glb-open-in-app')).toBeTruthy();
    expect(screen.getByTestId('shared-glb-bookmark')).toBeTruthy();
  });

  it('shows authoritative share expiry instead of token or embedded expiry', () => {
    render(<SharedGlbInfoCard info={info({ shareExpiresAt: '2026-12-07T12:00:00Z',
      tokenExpiresAt: '2026-11-07T12:10:00Z', meta: { v: 2, expiresAt: '2027-01-01T00:00:00Z' } })} />);
    expect(screen.getByTestId('shared-glb-expiry').textContent)
      .toBe(`Shared link - expires ${new Date('2026-12-07T12:00:00Z').toLocaleDateString()}`);
  });

  it('does not show a deadline when only token expiry is known', () => {
    render(<SharedGlbInfoCard info={info({ tokenExpiresAt: '2026-11-07T12:10:00Z' })} />);
    expect(screen.queryByTestId('shared-glb-expiry')).toBeNull();
  });

  it('never offers downloads even when legacy info permits them', () => {
    setSharedGlb(info({ allowDownload: true, downloadAllowed: true }), payload);
    render(<SharedGlbInfoCardHost />);
    expect(screen.queryByTestId('shared-glb-download')).toBeNull();
  });

  it('offers reporting only when shareId is present', () => {
    const view = render(<SharedGlbInfoCard info={info()} onReport={vi.fn()} />);
    expect(screen.queryByTestId('shared-glb-report-link')).toBeNull();
    view.rerender(<SharedGlbInfoCard info={info({ shareId: 'hosted-share' })} onReport={vi.fn()} />);
    expect(screen.getByTestId('shared-glb-report-link').textContent).toBe('Report this model');
  });

  it('opens the report dialog lazily and sends the selected reason and message by POST', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
    restoreApi = configureShareApi({ baseUrl: 'https://share.example.test/v2', fetchImpl });
    setSharedGlb(info({ shareId: 'hosted-share' }), payload);
    render(<SharedGlbInfoCardHost />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByTestId('shared-glb-report-link'));
    await screen.findByRole('dialog', { name: 'Report this model' });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Reason' }));
    expect(screen.getAllByRole('option')).toHaveLength(SHARE_REPORT_REASONS.length);
    fireEvent.click(screen.getByRole('option', { name: 'Copyright infringement' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Message (optional)' }), { target: { value: 'This is my model.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await screen.findByText('Thank you. Your report has been submitted.');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, request] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://share.example.test/v2/shares/hosted-share/report');
    expect(request?.method).toBe('POST');
    expect(JSON.parse(request?.body as string)).toEqual({ reason: 'copyright', message: 'This is my model.' });
    expect(request?.headers).not.toHaveProperty('Authorization');
    expect(request?.headers).not.toHaveProperty('X-Rv-Delete-Key');
    // The footer "Close" (text button) — RvDialog (plan-2578) also renders an icon X
    // labelled "Close", which closes the same way; the test means the footer button.
    fireEvent.click(screen.getByText('Close', { selector: 'button' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('limits optional messages to 500 characters and reports rate limiting clearly', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: {
      code: 'rate-limited', message: 'Internal rate limit',
    } }), { status: 429 }));
    restoreApi = configureShareApi({ baseUrl: 'https://share.example.test/v2', fetchImpl });
    setSharedGlb(info({ shareId: 'hosted-share' }), payload);
    render(<SharedGlbInfoCardHost />);
    fireEvent.click(screen.getByTestId('shared-glb-report-link'));
    const message = await screen.findByRole('textbox', { name: 'Message (optional)' });
    expect(message.getAttribute('maxlength')).toBe('500');
    fireEvent.change(message, { target: { value: 'x'.repeat(501) } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await screen.findByText('Too many reports, try later');
    expect(JSON.parse(fetchImpl.mock.calls[0]![1]?.body as string).message).toHaveLength(500);
    expect(screen.getByRole('button', { name: 'Send report' }).hasAttribute('disabled')).toBe(false);
  });

  it('cancels a report without a request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    restoreApi = configureShareApi({ fetchImpl });
    setSharedGlb(info({ shareId: 'hosted-share' }), payload);
    render(<SharedGlbInfoCardHost />);
    fireEvent.click(screen.getByTestId('shared-glb-report-link'));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Share links and reports', () => {
  it('uses the final terms and contact URLs', () => {
    expect(SHARE_TERMS_URL).toBe('https://realvirtual.io/en/terms/#part-e');
    expect(SHARE_CONTACT_URL).toBe('https://realvirtual.io/en/order/?mode=quote');
  });

  it.each(['http://example.org', 'javascript:alert(1)', 'data:text/html,hello', '//example.org', '/relative', 'invalid'])
    ('rejects non-HTTPS links: %s', value => { expect(shareHttpsUrl(value)).toBeUndefined(); });

  it('accepts absolute HTTPS links', () => {
    expect(shareHttpsUrl(SHARE_CTA_URL)).toBe(SHARE_CTA_URL);
  });

  it('encodes the share id and omits an absent optional message', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 202 }));
    restoreApi = configureShareApi({ baseUrl: 'https://share.example.test/v2', fetchImpl });
    await reportShare('id/with space', { reason: 'other' });
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://share.example.test/v2/shares/id%2Fwith%20space/report');
    expect(JSON.parse(fetchImpl.mock.calls[0]![1]?.body as string)).toEqual({ reason: 'other' });
  });

  it('rejects oversized reports before sending them', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    restoreApi = configureShareApi({ fetchImpl });
    await expect(reportShare('hosted-share', { reason: 'other', message: 'x'.repeat(501) }))
      .rejects.toMatchObject({ code: 'bad-request' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

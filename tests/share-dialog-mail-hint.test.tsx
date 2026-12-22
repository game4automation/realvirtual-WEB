// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { clearShareDraft, configureShareApi, fetchShareLimits, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';

let restore: (() => void) | undefined;
afterEach(() => {
  cleanup(); clearShareDraft(); clearShareConsent();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY); restore?.(); restore = undefined;
});
function setup(mailEnabled: unknown) {
  const stub = new ShareBackendStub({ altchaTestMode: true });
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: async (input, init) => {
    const response = await stub.fetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/limits') || !response.ok) return response;
    const body = await response.json();
    if (mailEnabled !== undefined) body.mailEnabled = mailEnabled;
    return Response.json(body);
  } });
  return stub;
}
const oldHint = 'Only used to contact you about this share. Never shown in the link.';
// plan-2327 F11: the mail of an encrypted share carries the delete button, never the opening link.
const mailHint = "We'll email you a button to delete this share, but not the link: it is shown only here, so keep it safe. Your address is never shown in the link.";
it.each([true, false, undefined, 'true', 1, null])('uses the mail hint only for a boolean true limits flag (%s)', async flag => {
  setup(flag);
  expect((await fetchShareLimits())?.mailEnabled).toBe(flag === true);
  render(createElement(ShareDialog, { open: true, onClose: () => {}, getBytes: () => shareGlbBytes() }));
  await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
  expect(screen.getByText(flag === true ? mailHint : oldHint)).toBeTruthy();
  expect(screen.queryByText(flag === true ? oldHint : mailHint)).toBeNull();
});
it('preserves the email validation error when the mail hint is enabled', async () => {
  const stub = setup(true);
  render(createElement(ShareDialog, { open: true, onClose: () => {}, getBytes: () => shareGlbBytes() }));
  await screen.findByText(mailHint);
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'invalid-address' } });
  fireEvent.click(screen.getByTestId('share-submit'));
  expect(screen.getByText('Enter a valid e-mail address.')).toBeTruthy();
  expect(stub.requests.some(r => r.method === 'POST' && r.url.endsWith('/uploads'))).toBe(false);
});

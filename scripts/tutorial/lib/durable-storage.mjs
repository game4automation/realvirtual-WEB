// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Durable storage for a profile take, so navigator.storage.persist() answers true and the "did not
 * grant persistent storage" banner of a fresh document never shows in a take. Only a persistent
 * profile can hold the grant (an incognito context refuses persist() regardless), so the caller
 * runs this for `--profile` takes only.
 *
 * Best effort: a failure is logged and the take continues (the banner is then visible, which the
 * take review catches in its first frames).
 *
 * @param {import('playwright').BrowserContext} context persistent context of the take
 * @param {string} origin origin of the page under test, e.g. `http://127.0.0.1:5173`
 */
export async function grantDurableStorage(context, origin) {
  try {
    const grantPage = context.pages()[0];
    if (!grantPage) return;
    const cdp = await context.newCDPSession(grantPage);
    // The session stays attached for the whole take: detaching it drops the grant again
    // (measured 2026-12-11: persist() false after detach, true without).
    await cdp.send('Browser.grantPermissions', { origin, permissions: ['durableStorage'] });
  } catch (error) {
    console.warn(`[tutorial] durable storage grant failed: ${error?.message ?? error}`);
  }
}

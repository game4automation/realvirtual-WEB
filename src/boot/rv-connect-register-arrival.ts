// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { CONNECT_OPEN_PANEL_COMMAND, ensureConnectCommandsRegistered } from '../core/hmi/connect-commands';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { whenUsageGranted, needsTermsForAction, requireTermsForAction } from '../core/hmi/usage-gate';

const handled = new WeakSet<RVViewer>();

/** Called after HMI initialization; the panel manager retains the request until its host mounts. */
export async function applyConnectRegisterArrival(
  viewer: RVViewer, params: URLSearchParams, embed = __RV_EMBED__,
): Promise<void> {
  if (embed || !params.has('connect') || handled.has(viewer)) return;
  handled.add(viewer);
  let refused = false;
  try {
    if (params.get('connect') !== 'register') return;
    await viewer.whenSceneReady();
    if (needsTermsForAction() && !await requireTermsForAction('Open CONNECT registration')) {
      refused = true;
      return;
    }
    // The HMI may still be behind consent. Use its existing signal, never a boot wait or poll.
    await whenUsageGranted();
    ensureConnectCommandsRegistered();
    const result = await commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND,
      { section: 'register' }, { origin: 'ui', viewer });
    if (!result.ok) console.warn('[entry] CONNECT registration arrival refused', result);
  } finally {
    if (refused) handled.delete(viewer);
    else {
      const url = new URL(window.location.href);
      url.searchParams.delete('connect');
      window.history.replaceState(window.history.state, '', url);
    }
  }
}

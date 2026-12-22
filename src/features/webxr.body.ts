// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Body of the `webxr` feature. Imported ONLY through `webxr.probe.ts`'s
 * `load: () => import('./webxr.body')`, after the browser said it can present.
 */

import type { RVViewer } from '../core/rv-viewer';
import { WebXRPlugin } from '../plugins/webxr-plugin';

const watched = new WeakSet<object>();

async function ensurePlugin(viewer: RVViewer): Promise<void> {
  if (viewer.getPlugin('webxr')) return;
  const plugin = new WebXRPlugin();
  // Registered with its support answer known, so the AR entry sees `arSupported` at once.
  await plugin.whenSupportChecked();
  if (!viewer.getPlugin('webxr')) viewer.use(plugin, 'core');
}

/** Idempotent: one core WebXRPlugin, kept registered for every document. */
export async function activate(viewer: RVViewer): Promise<void> {
  await ensurePlugin(viewer);
  if (watched.has(viewer)) return;
  watched.add(viewer);
  // A model pack that still registers its own WebXRPlugin removes `webxr` again when it
  // unregisters (model switch, planner mode); the next document keeps XR all the same.
  viewer.on('plugins-changed', ({ kind, id }) => {
    if (kind === 'removed' && id === 'webxr') void ensurePlugin(viewer);
  });
}

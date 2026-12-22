// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `createExtensionViewer()` — the plugin-lifecycle harness of `core-toggle-viewer.ts` plus a
 * plugin context whose `events` is a real emitter, so a customer-extension plugin can subscribe
 * in `init` (plan-2329 tests). `createCoreViewer()` installs `_pluginContext: {}`, on which
 * `forPlugin()` would throw inside `use()` and look like an init failure of the plugin.
 */

import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { clearAllProblems, getProblems, type ProblemEntry } from '../../src/core/hmi/problems-store';
import { EXTENSION_LOAD_FAILED_CODE } from '../../src/core/rv-extension-loader';
import type { RVViewer } from '../../src/core/rv-viewer';
import { createCoreViewer } from './core-toggle-viewer';

export function createExtensionViewer() {
  const harness = createCoreViewer();
  const events = new EventEmitter<ViewerEvents>();
  harness.internals._pluginContext = { forPlugin: () => ({ events }) };
  return { ...harness, events };
}

/** The extension load problems currently in the store. */
export function extensionProblems(): ProblemEntry[] {
  return getProblems().filter((p) => p.code === EXTENSION_LOAD_FAILED_CODE);
}

/** Empty the Problems store between tests. */
export function resetExtensionProblems(): void {
  clearAllProblems();
}

/**
 * Register inert, non-core document plugins (origin `project`) for the ids a test's
 * `rv_plugins` list names. A declared id that is not registered would send the viewer's
 * model-loaded notification into `resolvePlugin` (lazy factories, then an external plugin
 * fetch next to the model) — machinery the harness does not model and these tests do not
 * test. Explicit at the call site so plugin-count assertions elsewhere stay exact.
 */
export function registerDocumentPlugins(viewer: RVViewer, ...ids: string[]): void {
  for (const id of ids) viewer.use({ id }, 'project');
}

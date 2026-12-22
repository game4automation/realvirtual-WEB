// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { panelOpeners, subscribePanelOpeners } from '../core/hmi/panel-registry';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../core/hmi/ui-panel-commands';

function requestedAtEntry(): boolean {
  const current = new URLSearchParams(location.search);
  if (current.get('welcome') !== 'open') return false;
  // SceneStore can write the default document into history before scene:ready.
  // Only an explicit deep link on arrival takes precedence over Home.
  const navigation = performance.getEntriesByType('navigation')[0];
  const entry = navigation && new URL(navigation.name).searchParams;
  const params = entry?.get('welcome') === 'open' ? entry : current;
  return !['doc', 'project', 'projectUrl', 'scene', 'model'].some(key => params.has(key));
}

// The URL and the registered Welcome window are shared by all viewers on the page.
let pending = false;

async function openWelcome(viewer: RVViewer): Promise<void> {
  try {
    if (!requestedAtEntry()) return;
    ensureUiPanelCommandsRegistered();
    const result = await commandRegistry.execute('ui.panel.open', { panelId: 'welcome' }, { origin: 'ui', viewer });
    const url = new URL(location.href);
    if (!result.ok || url.searchParams.get('welcome') !== 'open') return;
    url.searchParams.delete('welcome');
    history.replaceState(history.state, '', url);
  } finally {
    pending = false;
  }
}

export function activate(viewer: RVViewer): void | Promise<void> {
  if (typeof window === 'undefined' || pending || !requestedAtEntry()) return;
  pending = true;
  if (panelOpeners.has('welcome')) return openWelcome(viewer);

  // A build without this overlay must never block scene activation.
  const offOpeners = subscribePanelOpeners(() => {
    if (!panelOpeners.has('welcome')) return;
    offOpeners();
    offClear();
    void openWelcome(viewer);
  });
  const offClear = viewer.on('model-cleared', () => {
    offOpeners();
    offClear();
    pending = false;
  });
}

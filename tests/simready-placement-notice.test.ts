// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { registerLibrarySourceProvider, resetLibrarySourceRegistryForTests } from '../src/core/library/library-source-registry';
import { resetSimReadyNoticeForTests, SIMREADY_IMPORT_NOTICE } from '../src/core/library/library-source-badge';
import { hideInfoOverlay, showInfoOverlay } from '../src/core/hmi/info-overlay-store';
vi.mock('../src/core/hmi/info-overlay-store', { spy: true });
import { setupPlanner, VIRTUAL_ENTRY, dragAndDrop } from './_layout-planner-async-harness';

afterEach(() => {
  hideInfoOverlay();
  resetSimReadyNoticeForTests();
  resetLibrarySourceRegistryForTests();
});

it('shows the raw import notice once for two placements, using the registered provider', async () => {
  const entry = { ...VIRTUAL_ENTRY, id: 'raw-part' };
  registerLibrarySourceProvider({
    id: 'simready', subscribe: () => () => {},
    listSources: () => [{
      id: 'simready-central', label: 'Raw parts', kind: 'cloud', loaded: true, writable: false,
      listEntries: () => [entry], getEntry: id => id === entry.id ? entry : null,
      resolveAsset: async () => ({ url: 'blob:part' }),
    }],
  });
  const { plugin, viewer } = setupPlanner();
  vi.mocked(showInfoOverlay).mockClear();
  try {
    await plugin.placeComponent(entry, [0, 0, 0]);
    expect(showInfoOverlay).toHaveBeenCalledWith(SIMREADY_IMPORT_NOTICE, { autoHideMs: 12000, showSpinner: false });
    hideInfoOverlay();
    await dragAndDrop(plugin, entry, [1, 1]);
    expect(plugin.store.getSnapshot().placed).toHaveLength(2);
    expect(vi.mocked(showInfoOverlay).mock.calls.filter(([message]) => message === SIMREADY_IMPORT_NOTICE)).toHaveLength(1);
  } finally {
    plugin.onDeactivate(viewer as never);
  }
});

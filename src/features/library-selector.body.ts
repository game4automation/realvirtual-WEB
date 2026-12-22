// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../core/rv-viewer';
import { LibrarySelectorDialogHost } from '../core/library/LibrarySelectorDialogHost';
import { librarySelectorDialogFor } from '../core/library/library-selector-dialog-store';
import '../core/engine/rv-library-selector';

export async function activate(viewer: RVViewer): Promise<void> {
  if (typeof document === 'undefined') return;
  (await import('../core/hmi/rv-library-selector-field-renderer')).registerLibrarySelectorFieldRenderers();
  const id = 'library-selector-dialog';
  if (!viewer.uiRegistry || viewer.getPlugin(id)) return;
  const dialog = librarySelectorDialogFor(viewer);
  viewer.use({
    id, core: true,
    slots: [{ slot: 'overlay', component: LibrarySelectorDialogHost }],
    // A preparation command can itself reload this document.
    onModelCleared: dialog.onModelCleared,
    onDeactivate: dialog.reset,
    dispose: dialog.reset,
  }, 'core');
}

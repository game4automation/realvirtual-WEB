// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense, useLayoutEffect, useSyncExternalStore } from 'react';
import type { UISlotProps } from '../rv-ui-plugin';
import { librarySelectorDialogFor } from './library-selector-dialog-store';

const DialogBody = lazy(() => import('./LibrarySelectorDialog').then(m => ({ default: m.LibrarySelectorDialog })));

export function LibrarySelectorDialogHost({ viewer }: UISlotProps) {
  const dialog = librarySelectorDialogFor(viewer);
  useLayoutEffect(dialog.mountHost, [dialog]);
  const open = useSyncExternalStore(dialog.subscribe, () => dialog.getSnapshot().open);
  return open ? (
    <Suspense fallback={<div role="status">Loading library…</div>}>
      <DialogBody viewer={viewer} />
    </Suspense>
  ) : null;
}

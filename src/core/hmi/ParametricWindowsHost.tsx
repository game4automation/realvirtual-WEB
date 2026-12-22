// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense, useSyncExternalStore } from 'react';
import type { UISlotProps } from '../rv-ui-plugin';
import { parametricWindowsFor } from './parametric-window-store';

const ParametricWindow = lazy(() => import('./ParametricWindow'));
export function ParametricWindowsHost({ viewer }: UISlotProps) {
  const store = parametricWindowsFor(viewer);
  const windows = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return <Suspense fallback={null}>{windows.map(target => <ParametricWindow key={target.key}
    viewer={viewer} target={target} onClose={() => store.close(target.key)} />)}</Suspense>;
}

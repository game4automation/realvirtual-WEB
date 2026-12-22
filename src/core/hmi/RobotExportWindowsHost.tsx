// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense, useSyncExternalStore } from 'react';
import type { UISlotProps } from '../rv-ui-plugin';
import { robotExportWindowFor } from './robot-export-window-store';

const RobotProgramExportWindow = lazy(() => import('./RobotProgramExportWindow').then(m => ({ default: m.RobotProgramExportWindow })));
export function RobotExportWindowsHost({ viewer }: UISlotProps) {
  const store = robotExportWindowFor(viewer);
  const target = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return target ? <Suspense fallback={<div role="status">Loading robot program export…</div>}>
    <RobotProgramExportWindow key={target.pathAddress} viewer={viewer} target={target} onClose={store.close} />
  </Suspense> : null;
}

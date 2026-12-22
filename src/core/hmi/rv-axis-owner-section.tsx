// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { Typography } from '@mui/material';
import type { RVDrive } from '../engine/rv-drive';
import type { RVIKPath } from '../engine/rv-ik-path';
import { axisOwnerLabel, subscribeAxisOwnership } from '../engine/rv-axis-ownership';
import { subscribeProblems } from './problems-store';
import type { InspectorExtensionProps } from './rv-inspector-section-store';
import { InspectorRow } from './rv-inspector-row';
import { FieldMessage } from './rv-inspector-hint';
import { FS, INK_MID } from './shared-sx';

/** Read-only runtime status; claim events refresh a stationary selection. */
export function AxisOwnerSection({ viewer, node }: InspectorExtensionProps) {
  const drive = viewer.registry?.componentOn<RVDrive>(node, 'Drive');
  const path = viewer.registry?.componentOn<RVIKPath>(node, 'IKPath');
  const label = useSyncExternalStore(subscribeAxisOwnership, () => drive ? axisOwnerLabel(drive) : null);
  // The path also clears its warning on cancel/reset, without an ownership change.
  const pausedBy = useSyncExternalStore(subscribeProblems, () => path?.pausedBy ?? null);
  return <>
    {label !== null && <InspectorRow label="Control">
      <Typography sx={{ fontSize: FS.body, color: INK_MID, overflowWrap: 'anywhere' }}>controlled by {label}</Typography>
    </InspectorRow>}
    {pausedBy !== null && <FieldMessage id={`axis-claim-pause-${node.uuid}`} severity="warning" text={pausedBy} />}
  </>;
}

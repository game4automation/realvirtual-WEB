// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Typography } from '@mui/material';
import type { SectionContentProps } from './rv-section-content-registry';
import type { RVDrive } from '../engine/rv-drive';
import { useChangeGatedTick } from '../../hooks/use-change-gated-tick';
import { InspectorRow } from './rv-inspector-row';
import { FS } from './shared-sx';

export default function ExternalAxisSection({ viewer, nodePath }: SectionContentProps) {
  const drive = () => viewer?.registry?.getByPath<RVDrive>('Drive', nodePath);
  const read = () => {
    const d = drive();
    return `${d?.currentPosition}:${d?.UseLimits}:${d?.LowerLimit}:${d?.UpperLimit}`;
  };
  useChangeGatedTick({ read, resetKey: nodePath });
  const d = drive();
  const range = d?.UseLimits && Number.isFinite(d.LowerLimit) && Number.isFinite(d.UpperLimit)
    ? `${Math.min(d.LowerLimit, d.UpperLimit)} … ${Math.max(d.LowerLimit, d.UpperLimit)} mm` : 'No limits';
  return <>
    <InspectorRow label="Position"><Typography sx={{ fontSize: FS.label }}>
      {d ? `${d.currentPosition} mm` : 'Drive unavailable'}
    </Typography></InspectorRow>
    <InspectorRow label="Range"><Typography sx={{ fontSize: FS.label }}>
      {d ? range : 'Drive unavailable'}
    </Typography></InspectorRow>
  </>;
}

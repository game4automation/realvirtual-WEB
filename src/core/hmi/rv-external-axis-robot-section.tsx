// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Button, Typography } from '@mui/material';
import type { SectionContentProps } from './rv-section-content-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { externalAxisLinkOf } from '../engine/rv-external-axis-registry';
import { useChangeGatedTick } from '../../hooks/use-change-gated-tick';
import { InspectorRow } from './rv-inspector-row';
import { FS, INK_LOW } from './shared-sx';

export default function ExternalAxisRobotSection({ viewer, nodePath }: SectionContentProps) {
  const read = () => {
    const robot = viewer?.registry?.getByPath<RVRobotIK>('RobotIK', nodePath);
    return externalAxisLinkOf(robot);
  };
  useChangeGatedTick({ read, resetKey: nodePath });
  const link = read();
  if (!link) return null;
  const path = viewer?.registry?.getPathForNode(link.drive.node);
  return <InspectorRow label="External axis">
    <Button size="small" aria-label={`Select external axis ${link.drive.node.name}`} disabled={!path}
      onClick={() => { if (path) viewer?.selectionManager.select(path); }}
      sx={{ minWidth: 0, p: 0, fontSize: FS.label, textTransform: 'none' }}>
      {link.drive.node.name} ↗
    </Button>
    {link.unusable && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>{link.unusable}</Typography>}
  </InspectorRow>;
}

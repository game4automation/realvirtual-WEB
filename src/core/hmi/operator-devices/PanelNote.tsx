// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box } from '@mui/material';
import { InfoOutlined, WarningAmberOutlined } from '@mui/icons-material';
import { FS, ICON_SIZE, INK_LOW, WARN } from '../shared-sx';
import type { PanelNoteConfig } from './operator-panel-model';

/** Quiet guidance on the plate, without alarm styling. */
export function PanelNote({ note, compact }: { note: PanelNoteConfig; compact?: boolean }) {
  const tone = note.tone ?? 'info';
  const icon = note.icon ?? (tone === 'caution' ? 'warning' : 'info');
  const Icon = icon === 'warning' ? WarningAmberOutlined : InfoOutlined;
  return (
    <Box
      role="note" data-panel-note="" data-tone={tone} data-icon={icon}
      sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, width: '100%', minWidth: 0, color: INK_LOW }}
    >
      <Icon aria-hidden="true" sx={{ fontSize: ICON_SIZE.sm, flex: '0 0 auto', color: tone === 'caution' ? WARN : INK_LOW }} />
      <Box component="span" sx={{ minWidth: 0, fontSize: compact ? FS.micro : FS.label, lineHeight: 1.4, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
        {note.text}
      </Box>
    </Box>
  );
}

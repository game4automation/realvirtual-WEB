// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Box, Chip } from '@mui/material';
import {
  ACCENT, ACCENT_TINT, CHIP_HOVER, CHIP_RADIUS, FS, INK_HIGH, INK_MID,
  PROJECT_KIND_BORDER, PROJECT_KIND_BORDER_SELECTED,
} from '../shared-sx';
import { ROW_MAX_WIDTH } from './ProjectsList';
import {
  chipsVisible, countKinds, filterRows, PROJECT_KIND_LABELS, PROJECT_KIND_OPTIONS,
  readKindSelection, writeKindSelection, type KindSelection,
} from './project-kind-filter';

/** Kept above the search/list branch: searching never changes the remembered selection. */
export function useProjectKindFilter<T extends { kind?: unknown }>(rows: readonly T[]) {
  const [selection, setSelection] = useState<KindSelection>(readKindSelection);
  const select = (next: KindSelection) => { setSelection(next); writeKindSelection(next); };
  return { rows: filterRows(rows, selection), selection, select, clear: () => select([]) };
}

/** Counts always describe the complete list, including while model search is active. */
export function ProjectKindChips({ rows, selection, onChange }: {
  rows: readonly { kind?: unknown }[];
  selection: KindSelection;
  onChange: (next: KindSelection) => void;
}) {
  const counts = countKinds(rows);
  if (!chipsVisible(counts)) return null;
  return (
    <Box sx={{ px: 2, pt: 2 }}>
      <Box role="group" aria-label="Filter projects by kind"
        sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, maxWidth: ROW_MAX_WIDTH, mx: 'auto' }}>
      {(['all', ...PROJECT_KIND_OPTIONS, null] as const).map(kind => {
        const all = kind === 'all';
        const active = all ? selection.length === 0 : selection.includes(kind);
        const label = all ? 'All' : kind === null ? 'No kind' : PROJECT_KIND_LABELS[kind];
        const count = all ? rows.length : counts[kind ?? 'none'];
        const borderColor = all ? (active ? ACCENT : undefined)
          : (active ? PROJECT_KIND_BORDER_SELECTED : PROJECT_KIND_BORDER)[kind ?? 'none'];
        return (
          <Chip key={kind ?? 'none'} label={`${label} ${count}`} size="small" variant="outlined"
            aria-pressed={active}
            onClick={() => onChange(all ? [] : active ? selection.filter(k => k !== kind) : [...selection, kind])}
            sx={{ borderRadius: CHIP_RADIUS, fontSize: FS.label,
              color: active ? (all ? ACCENT : INK_HIGH) : INK_MID,
              borderColor, bgcolor: all && active ? ACCENT_TINT : 'transparent',
              ...(!all ? { '&:hover': { bgcolor: CHIP_HOVER } } : {}) }} />
        );
      })}
      </Box>
    </Box>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { loadSet, persistCollapsed } from './collapse';
import { Box, Typography } from '@mui/material';
import { ChevronRight, ExpandMore } from '@mui/icons-material';
import { ACCENT, FS, ICON_SIZE, INK_LOW } from './shared-sx';
import type { MouseEvent } from 'react';

import { ADVANCED_GROUP, type FieldGroupKey } from './rv-advanced-group';

const ADVANCED_STORAGE_KEY = 'rv-inspector-advanced-open';
const GROUP_STORAGE_KEY = 'rv-inspector-group-collapsed';

/** A heading only: field wrappers remain siblings owned by the section. */
export function FieldGroup({ title, open, onToggle }: {
  title: string; open: boolean; onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
      <Box
        data-testid={`rv-field-group-${title}`}
        component="button"
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        sx={{
          display: 'flex', alignItems: 'center', gap: 0.25, width: '100%', px: 1, minHeight: 24,
          background: 'none', border: 0, cursor: 'pointer', textAlign: 'left',
          fontSize: FS.label, fontWeight: 600, color: INK_LOW,
          '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: -1 },
        }}
      >
        {open ? <ExpandMore sx={{ fontSize: ICON_SIZE.sm }} /> : <ChevronRight sx={{ fontSize: ICON_SIZE.sm }} />}
        <Typography component="span" sx={{ fontSize: FS.label, fontWeight: 600, color: 'inherit' }}>{title}</Typography>
      </Box>
  );
}

export function isGroupOpen(componentType: string, title: FieldGroupKey): boolean {
  if (title === ADVANCED_GROUP) return loadSet(ADVANCED_STORAGE_KEY).has(componentType);
  return !loadSet(GROUP_STORAGE_KEY).has(`${componentType}:${title}`);
}

export function toggleGroup(componentType: string, title: FieldGroupKey, open = isGroupOpen(componentType, title)): void {
  if (title === ADVANCED_GROUP) {
    persistCollapsed(ADVANCED_STORAGE_KEY, componentType, !open);
    return;
  }
  persistCollapsed(GROUP_STORAGE_KEY, `${componentType}:${title}`, open);
}

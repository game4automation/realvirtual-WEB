// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box, Tooltip } from '@mui/material';
import { Inventory2, Cloud, CloudDownload, Folder, Storage } from '@mui/icons-material';
import { librarySourceBadge, librarySourceCategory, type LibrarySourceFacts } from './library-source-badge';

const ICONS = { Inventory2, Cloud, CloudDownload, Folder, Storage };

export function LibrarySourceIcon({ source }: { source: LibrarySourceFacts }) {
  const badge = librarySourceBadge(source);
  const Icon = ICONS[badge.icon];
  return <Icon sx={{ fontSize: 14, flexShrink: 0 }} />;
}

export function LibrarySourceBadge({ source }: { source: LibrarySourceFacts }) {
  const badge = librarySourceBadge(source);
  return (
    <Tooltip title={badge.tooltip} describeChild>
      <Box component="span" data-testid="library-source-badge"
        sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, mr: 0.5, fontSize: 10, color: 'text.secondary', whiteSpace: 'nowrap' }}>
        <LibrarySourceIcon source={source} />{badge.word}
      </Box>
    </Tooltip>
  );
}

/**
 * The area marking above a library's parts. Only the online library carries one:
 * its "Online · Beta" badge marks the whole area as beta, once. Every other
 * origin (Built-in, Folder, Browser, Source) and the SimReady notice live in the
 * part tooltip (plan-2302 acceptance 2026-11-09), so this renders nothing there.
 */
export function LibrarySourceHeader({ source }: { source: LibrarySourceFacts }) {
  if (librarySourceCategory(source) !== 'hosted') return null;
  return (
    <Box data-testid="library-area-badge" sx={{ px: 1.5, py: 0.5 }}>
      <LibrarySourceBadge source={source} />
    </Box>
  );
}

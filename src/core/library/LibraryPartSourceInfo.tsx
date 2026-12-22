// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { IconButton, Tooltip } from '@mui/material';
import { InfoOutlined } from '@mui/icons-material';
import { ICON_SIZE, INK_LOW } from '../hmi/shared-sx';
import { LIBRARY_TOOLTIP_SLOT_PROPS, LibraryPartTooltip } from './LibraryPartTooltip';
import type { LibrarySourceFacts } from './library-source-badge';
import type { LibraryCatalogEntry } from './library-types';

/**
 * Source and licence of the selected library part in the project detail card:
 * one info icon, the facts in its tooltip (plan-2302 acceptance 2026-11-09 —
 * the card itself shows only name and picture).
 */
export function LibraryPartSourceInfo({ source, entry, libraryLabel }: {
  source: LibrarySourceFacts;
  entry: LibraryCatalogEntry;
  libraryLabel?: string | null;
}) {
  return (
    <Tooltip
      title={<LibraryPartTooltip name={entry.name} source={source} libraryLabel={libraryLabel} license={entry.license} tags={entry.tags} />}
      slotProps={LIBRARY_TOOLTIP_SLOT_PROPS}
      placement="bottom-start"
    >
      <IconButton size="small" aria-label="Source and license" data-testid="library-part-info" sx={{ p: 0.25, color: INK_LOW }}>
        <InfoOutlined sx={{ fontSize: ICON_SIZE.md }} />
      </IconButton>
    </Tooltip>
  );
}

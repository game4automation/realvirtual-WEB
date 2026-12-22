// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LibraryPartTooltip — everything a library part says about itself beyond its
 * name and picture: origin, licence, library, SimReady notice, tags and the
 * behaviour description (plan-2302 acceptance 2026-11-09: "infos only in the
 * tooltip"). Cards, lists and the detail card show the name and picture only;
 * this body is the one place the rest lives.
 *
 * Hierarchy: name, then the origin as a small chip, then label/value rows,
 * then the longer prose. Type sizes and inks come from the inspector scale in
 * `shared-sx.ts`; the surface is {@link RICH_TOOLTIP_SX}, the same as the
 * document info tooltip, so both read as one family.
 */

import type { ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import { FS, INK_HIGH, INK_LOW, INK_MID, LABEL_CHIP_SX, MONO, RICH_TOOLTIP_SX } from '../hmi/shared-sx';
import { LibrarySourceIcon } from './LibrarySourceBadge';
import { libraryLicenseSummary } from './LibraryLicense';
import { librarySourceBadge, librarySourceCategory, SIMREADY_IMPORT_NOTICE, type LibrarySourceFacts } from './library-source-badge';
import type { LibraryCatalogEntry } from './library-types';

/** `slotProps` for a MUI Tooltip that carries a {@link LibraryPartTooltip}. */
export const LIBRARY_TOOLTIP_SLOT_PROPS = { tooltip: { sx: { ...RICH_TOOLTIP_SX, maxWidth: 340 } } } as const;

const WRAP = { overflowWrap: 'anywhere', wordBreak: 'break-word' } as const;

/** The origin chip (icon + word), small, for the tooltip's second line. */
export function LibraryOriginChip({ source }: { source: LibrarySourceFacts }) {
  const badge = librarySourceBadge(source);
  return (
    <Box
      component="span"
      data-testid="library-origin-chip"
      sx={{ ...LABEL_CHIP_SX, display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: FS.micro, color: INK_MID }}
    >
      <LibrarySourceIcon source={source} />{badge.word}
    </Box>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <Typography component="dt" sx={{ fontSize: FS.micro, color: INK_LOW, lineHeight: 1.45, whiteSpace: 'nowrap' }}>{label}</Typography>
      <Typography component="dd" sx={{ m: 0, fontSize: FS.label, color: INK_MID, lineHeight: 1.45, minWidth: 0, ...WRAP }}>{children}</Typography>
    </>
  );
}

export interface LibraryPartTooltipProps {
  /** The part's full name (the card label is one clipped line). */
  name: string;
  /** Where the part comes from; absent for a part of the open project. */
  source?: LibrarySourceFacts | null;
  /** Display label of the library the part belongs to. */
  libraryLabel?: string | null;
  license?: LibraryCatalogEntry['license'];
  tags?: readonly string[];
  /** Behaviour or summary prose, last. */
  description?: string | null;
}

/** The tooltip body. Render it as a MUI Tooltip `title` with {@link LIBRARY_TOOLTIP_SLOT_PROPS}. */
export function LibraryPartTooltip({ name, source, libraryLabel, license, tags, description }: LibraryPartTooltipProps) {
  const licence = libraryLicenseSummary(license);
  const simReady = !!source && librarySourceCategory(source) === 'source';
  const tagText = tags && tags.length > 0 ? tags.join(', ') : null;
  const hasRows = !!(licence || libraryLabel || tagText);
  return (
    <Box data-testid="library-part-tooltip" sx={{ p: 0.5, maxWidth: 320 }}>
      <Typography data-testid="library-part-tooltip-name" sx={{ fontSize: FS.body, fontWeight: 600, color: INK_HIGH, lineHeight: 1.35, ...WRAP }}>
        {name}
      </Typography>
      {source && <Box sx={{ mt: 0.5 }}><LibraryOriginChip source={source} /></Box>}
      {hasRows && (
        <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: 1, rowGap: 0.25, m: 0, mt: 0.75 }}>
          {licence && (
            <Row label="License">
              {licence.name}
              {licence.note && <Box component="span" sx={{ display: 'block', fontSize: FS.micro, color: INK_LOW }}>{licence.note}</Box>}
            </Row>
          )}
          {libraryLabel && <Row label="Library">{libraryLabel}</Row>}
          {tagText && <Row label="Tags">{tagText}</Row>}
        </Box>
      )}
      {simReady && (
        <Typography data-testid="library-part-tooltip-simready" sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.45, mt: 0.75, ...WRAP }}>
          {SIMREADY_IMPORT_NOTICE}
        </Typography>
      )}
      {description && (
        <Typography sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.45, mt: 0.75, ...WRAP }}>{description}</Typography>
      )}
    </Box>
  );
}

/** Origin explanation of a whole library (Add-library list, project tree): word chip plus its sentence. */
export function LibrarySourceTooltip({ name, source, id }: { name: string; source: LibrarySourceFacts; id?: string }) {
  const badge = librarySourceBadge(source);
  return (
    <Box data-testid="library-source-tooltip" sx={{ p: 0.5, maxWidth: 320 }}>
      <Typography sx={{ fontSize: FS.body, fontWeight: 600, color: INK_HIGH, lineHeight: 1.35, ...WRAP }}>{name}</Typography>
      <Box sx={{ mt: 0.5 }}><LibraryOriginChip source={source} /></Box>
      <Typography sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.45, mt: 0.75, ...WRAP }}>{badge.tooltip}</Typography>
      {librarySourceCategory(source) === 'source' && (
        <Typography sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.45, mt: 0.5, ...WRAP }}>{SIMREADY_IMPORT_NOTICE}</Typography>
      )}
      {id && <Typography sx={{ fontSize: FS.micro, color: INK_LOW, mt: 0.75, fontFamily: MONO, ...WRAP }}>{id}</Typography>}
    </Box>
  );
}

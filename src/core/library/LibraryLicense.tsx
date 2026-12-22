// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Typography } from '@mui/material';
import { FS, INK_HIGH, LINK } from '../hmi/shared-sx';
import type { LibraryCatalogEntry } from './library-types';

/** One compact inspector value: body size, one line, ellipsis instead of wrapping. */
const LICENSE_VALUE_SX = { fontSize: FS.body, minWidth: 0, display: 'block' } as const;
const LICENSE_LINK_SX = {
  ...LICENSE_VALUE_SX,
  color: LINK,
  textDecoration: 'none',
  '&:hover, &:focus-visible': { textDecoration: 'underline' },
} as const;

/** Applies to every library part, whatever its licence: the parts are demonstration content. */
export const LIBRARY_DEMO_DISCLAIMER = 'For demonstration purposes only - no warranty that technical parameters (dimensions, masses, limits, kinematics) are correct.';

const REALVIRTUAL_LICENSE_NOTE = `Use only within realvirtual. ${LIBRARY_DEMO_DISCLAIMER} No redistribution, no use in other tools, no AI training.`;

export const REALVIRTUAL_LICENSE_TOOLTIP = `realvirtual Library License 1.0: ${REALVIRTUAL_LICENSE_NOTE}`;

/** Short licence name plus a one-line meaning, for the part tooltip. `null` without a licence. */
export function libraryLicenseSummary(license: LibraryCatalogEntry['license']): { name: string; note: string | null } | null {
  if (!license) return null;
  if (license.id === 'realvirtual-library-1.0') {
    return { name: 'realvirtual Library License 1.0', note: REALVIRTUAL_LICENSE_NOTE };
  }
  if (license.id === 'CC-BY-4.0') return { name: 'CC BY 4.0', note: `Attribution required. ${LIBRARY_DEMO_DISCLAIMER}` };
  const name = license.name?.trim() || license.id;
  return name ? { name, note: null } : null;
}

export function LibraryLicense({ license }: { license: LibraryCatalogEntry['license'] }) {
  if (!license) return null;
  const restricted = license.id === 'realvirtual-library-1.0';
  const cc = license.id === 'CC-BY-4.0';
  if (!restricted && !cc) return null;
  const text = restricted ? 'Use only within realvirtual' : 'CC BY 4.0';
  const candidate = license.url || (cc ? 'https://creativecommons.org/licenses/by/4.0/' : '');
  let href: string | undefined;
  try {
    if (new URL(candidate).protocol === 'https:') href = candidate;
  } catch { /* Invalid URLs render as plain text. */ }
  const title = restricted ? REALVIRTUAL_LICENSE_TOOLTIP : [license.name, LIBRARY_DEMO_DISCLAIMER].filter(Boolean).join(': ');
  return href
    ? <Typography component="a" noWrap href={href} target="_blank" rel="noopener noreferrer" title={title} sx={LICENSE_LINK_SX} onClick={(event) => event.stopPropagation()}>{text}</Typography>
    : <Typography component="span" noWrap title={title} sx={{ ...LICENSE_VALUE_SX, color: INK_HIGH }}>{text}</Typography>;
}

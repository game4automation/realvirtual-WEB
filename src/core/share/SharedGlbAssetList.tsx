// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The asset list of the shared-model card (plan-2810 P1, F11, D27): "contains N
 * placed assets", opened on click into every placed asset a share package
 * carries, with its origin and licence as the package manifest names them
 * (`openSharePackage` → `EmbeddedOrigin.url`), and what the receiver may do.
 *
 * Lazy (ui-surfaces 10): `SharedGlbInfoCard` imports it with `React.lazy` only
 * when a share lists assets, so the eager graph of the card does not grow.
 */
import { useState } from 'react';
import { Box, Link, Tooltip, Typography } from '@mui/material';
import type { EmbeddedOrigin } from '../engine/rv-glb-flatten';
import { isPackageOrigins } from './rv-share-package-origins';
import { FS, INK_LOW, INK_MID } from '../hmi/shared-sx';

/** D10: what a receiver of a package may do — said on the card that lists its parts. */
export const SHARED_PACKAGE_RECEIVER_NOTE = 'View and run only: saving a shared model with placed assets is not available.';

export default function SharedGlbAssetList({ origins }: { origins: readonly EmbeddedOrigin[] }) {
  const [open, setOpen] = useState(false);
  const n = origins.length;
  const packaged = isPackageOrigins(origins);
  // A18: a single-file share with flatten provenance (`rv_embedded_origins`) keeps its previous line; the
  // package list and its receiver note apply to share packages only.
  if (!packaged) {
    return (
      <Tooltip title={origins.map(o => o.url ?? o.assetId).join('\n')} placement="top">
        <Typography data-testid="shared-glb-embedded" sx={{ fontSize: FS.label, color: INK_LOW, mt: 0.5, cursor: 'help' }}>
          contains {n} embedded asset{n === 1 ? '' : 's'}
        </Typography>
      </Tooltip>
    );
  }
  return (
    <Box sx={{ mt: 0.5 }}>
      <Link component="button" data-testid="shared-glb-assets-toggle" aria-expanded={open} underline="none"
        onClick={() => setOpen(o => !o)} sx={{ display: 'block', fontSize: FS.label, color: INK_LOW, textAlign: 'left' }}>
        {`contains ${n} placed asset${n === 1 ? '' : 's'} ${open ? '▴' : '▾'}`}
      </Link>
      {open && (
        <Box data-testid="shared-glb-assets">
          <Box component="ul" sx={{ m: 0, mt: 0.25, pl: 2 }}>
            {origins.map((o, i) => (
              <Typography key={`${o.sha256}:${i}`} component="li" sx={{ fontSize: FS.label, color: INK_MID }}>
                {o.url ?? o.assetId}
              </Typography>
            ))}
          </Box>
          <Typography sx={{ fontSize: FS.label, color: INK_LOW, mt: 0.5 }}>{SHARED_PACKAGE_RECEIVER_NOTE}</Typography>
        </Box>
      )}
    </Box>
  );
}

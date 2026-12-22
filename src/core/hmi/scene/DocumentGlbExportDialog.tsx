// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Button, Checkbox, DialogActions, DialogContent, DialogTitle, FormControlLabel, Typography } from '@mui/material';
import type { ActiveDocumentExport } from '../../editor/active-document-view';
import { formatBytes } from '../../engine/rv-glb-flatten';
import { RvDialog } from '../RvDialog';

export type GlbExportEstimate = Awaited<ReturnType<NonNullable<ActiveDocumentExport['estimate']>>>;

interface DocumentGlbExportDialogProps {
  exp: ActiveDocumentExport;
  embed: boolean;
  estimate: GlbExportEstimate;
  exporting: boolean;
  onEmbed: (embed: boolean) => void;
  onClose: () => void;
  onExport: () => Promise<void>;
}

/** The existing GLB reference/flat choice, delivered only when its menu item is clicked. */
export function DocumentGlbExportDialog({ exp, embed, estimate, exporting, onEmbed, onClose, onExport }: DocumentGlbExportDialogProps) {
  return (
    <RvDialog open onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: 14, fontWeight: 600 }}>Export as .glb</DialogTitle>
      <DialogContent>
        <FormControlLabel
          control={(
            <Checkbox
              size="small"
              disabled={Boolean(exp.embedRefusal)}
              checked={embed}
              onChange={(e) => onEmbed(e.target.checked)}
            />
          )}
          label={<Typography sx={{ fontSize: 13 }}>Embed references</Typography>}
        />
        {exp.embedRefusal && (
          <Typography sx={{ fontSize: 12, mt: 0.5 }}>{exp.embedRefusal}</Typography>
        )}
        <Typography sx={{ fontSize: 12, opacity: 0.75, mt: 0.5 }}>
          {embed
            ? 'Referenced assets are written into the file. It runs anywhere on its own and still records what it was built from.'
            : 'References stay references. The file is smaller, and a corrected library asset still reaches it — but the recipient needs that library.'}
        </Typography>
        {estimate && estimate.occurrences > 0 && (
          <Typography sx={{ fontSize: 12, mt: 1.25 }}>
            {embed
              ? `About ${formatBytes(estimate.totalBytes)} — `
                + `${formatBytes(estimate.baseBytes)} scene plus `
                + `${estimate.distinctAssets} referenced asset`
                + `${estimate.distinctAssets === 1 ? '' : 's'} `
                + `(${estimate.occurrences} occurrence`
                + `${estimate.occurrences === 1 ? '' : 's'}).`
              : `About ${formatBytes(estimate.baseBytes)}.`}
          </Typography>
        )}
      </DialogContent>
      <DialogActions>
        <Button size="small" onClick={onClose} sx={{ textTransform: 'none' }}>Cancel</Button>
        <Button size="small" variant="contained" disabled={exporting} onClick={() => { void onExport(); }} sx={{ textTransform: 'none' }}>
          {exporting ? 'Exporting…' : 'Export'}
        </Button>
      </DialogActions>
    </RvDialog>
  );
}

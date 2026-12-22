// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useSyncExternalStore } from 'react';
import { Box, Button, Typography } from '@mui/material';
import type { UISlotProps } from '../rv-ui-plugin';
import { RvDialog } from '../hmi/RvDialog';
import { FS, INK_MID, RV_SCROLL_CLASS } from '../hmi/shared-sx';
import { selectorSocket } from '../hmi/library-selector-open-command';
import { AssetCard } from './AssetCard';
import { librarySelectorDialogFor } from './library-selector-dialog-store';

const CARD_MIN_PX = 112;

export function LibrarySelectorDialog({ viewer }: UISlotProps) {
  const dialog = librarySelectorDialogFor(viewer);
  const { open, node, options, busy, refusal } = useSyncExternalStore(dialog.subscribe, dialog.getSnapshot);
  const socket = node && selectorSocket(viewer, node);
  let robot = false;
  if (socket) socket.traverse(child => {
    if (child !== socket && viewer.registry?.componentOn(child, 'RobotIK')) robot = true;
  });
  return (
    <RvDialog open={open} onClose={dialog.close} forcedReason={busy ? 'running-operation' : undefined}
      title={robot ? 'Change robot' : 'Choose from library'} maxWidth="sm" fullWidth
      data-testid="library-selector-dialog"
      actions={<Button onClick={dialog.close} disabled={busy}>Cancel</Button>}>
      <Box sx={{ px: 3, pb: 2 }}>
        {robot && <Typography sx={{ fontSize: FS.body, color: INK_MID, mb: 1 }}>Your points are kept</Typography>}
        {!options && !refusal && <Typography role="status" sx={{ fontSize: FS.body }}>Loading library…</Typography>}
        {options && options.state !== 'ready' && <Typography role="status" sx={{ fontSize: FS.body }}>
          Online library unavailable. Check Settings &gt; Model &gt; Libraries.</Typography>}
        {options?.state === 'ready' && (
          <Box role="list" aria-label={robot ? 'Robots' : 'Library items'} aria-busy={busy || undefined}
            data-testid="library-selector-grid" className={RV_SCROLL_CLASS}
            sx={{
              // Keep square previews and one name line even when several rows need scrolling.
              display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(${CARD_MIN_PX}px, 1fr))`,
              gridAutoRows: 'max-content', gap: 1, maxHeight: '60vh', overflowY: 'auto', overflowX: 'hidden', alignContent: 'start',
            }}>
            {options.options.map(option => (
              <Box role="listitem" key={option.id} title={option.name} data-testid="library-selector-card" sx={{
                minWidth: 0, display: 'flex', '& > *': { flex: 1, minWidth: 0 },
                '& img': { width: '100%', height: 'auto', aspectRatio: '1', objectFit: 'contain' },
              }}>
                <AssetCard
                  entry={{ id: option.id, name: option.name, category: robot ? 'robot' : 'custom', thumbnailUrl: option.thumbnailUrl }}
                  variant="comfortable" selected={option.selected} showTags={false}
                  cornerBadge={option.selected ? 'current' : undefined}
                  cursor={busy || option.selected ? 'default' : 'pointer'}
                  onClick={() => { void dialog.choose(option); }}
                />
              </Box>
            ))}
          </Box>
        )}
        {refusal && <Typography role="alert" data-testid="library-selector-refusal"
          sx={{ fontSize: FS.body, mt: 1 }}>{refusal}</Typography>}
      </Box>
    </RvDialog>
  );
}

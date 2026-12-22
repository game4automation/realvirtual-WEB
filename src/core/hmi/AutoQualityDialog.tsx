// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * AutoQualityDialog — Modal shown once when auto-quality reduced the visual
 * preset to "Fast" (weak GPU / mobile at boot, or low FPS at runtime — see
 * auto-quality.ts). Dismissed with OK; points the user to Settings → Visual
 * where the preset can be changed back.
 *
 * Defers while the WelcomeModal is open (both fire on a first visit) so the
 * user never sees two stacked modals — the notice store keeps the message
 * until it is actually shown and dismissed.
 *
 * plan-2578 fix 10 (window sweep): it was a hand-built `position: fixed`
 * dialog without an X. It is an `RvDialog` now (contract ui-surfaces W1/W4/W8/
 * W12): the X "Close", Escape and a backdrop click all take the OK path —
 * the notice is informational, nothing is decided by leaving it.
 */

import { Box, DialogContent, Typography, Button } from '@mui/material';
import { RvDialog } from './RvDialog';
import SpeedIcon from '@mui/icons-material/Speed';
import { useAutoQualityNotice, clearAutoQualityNotice, type AutoQualityReason } from './auto-quality';
import {
  useMayShowStartupModal,
  useStartupModalRegistration,
} from './startup-modal-coordinator';

function messageFor(reason: AutoQualityReason, presetName: string): string {
  switch (reason) {
    case 'mobile':
      return `Visual quality was set to "${presetName}" for smooth performance on this mobile device.`;
    case 'weak-gpu':
      return `This device renders with a low-performance graphics unit, so visual quality was set to "${presetName}" for smooth performance.`;
  }
}

export function AutoQualityDialog() {
  const notice = useAutoQualityNotice();
  const mayShow = useMayShowStartupModal('autoquality');
  const open = !!notice && mayShow;
  useStartupModalRegistration('autoquality', open);

  if (!notice || !open) return null;

  return (
    <RvDialog
      open
      // Informational: the X, Escape and a backdrop click are OK (W4/W8/W9).
      onClose={clearAutoQualityNotice}
      aria-labelledby="rv-auto-quality-title"
      slotProps={{ paper: { sx: { width: 420, maxWidth: '95vw' } } }}
      title={(
        <Box component="span" id="rv-auto-quality-title" sx={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}>
          <SpeedIcon sx={{ color: '#4fc3f7', fontSize: 22 }} />
          Performance mode enabled
        </Box>
      )}
      actions={(
        <Button
          variant="contained"
          size="small"
          onClick={clearAutoQualityNotice}
          data-testid="auto-quality-ok"
          sx={{ textTransform: 'none', fontWeight: 600, minWidth: 80 }}
        >
          OK
        </Button>
      )}
    >
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, pt: 0.5 }}>
        <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
          {messageFor(notice.reason, notice.presetName)}
        </Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary', lineHeight: 1.7 }}>
          You can change this anytime under <strong style={{ color: '#fff' }}>Settings → Visual → Preset</strong>.
        </Typography>
      </DialogContent>
    </RvDialog>
  );
}
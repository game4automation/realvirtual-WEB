// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Button, DialogActions, DialogContent, DialogTitle, IconButton, Tooltip, Typography } from '@mui/material';
import { RvDialog } from './RvDialog';
import { Close, InfoOutlined, WarningAmberOutlined } from '@mui/icons-material';
import type { UISlotProps } from '../rv-ui-plugin';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { BOTTOM_BAR_HEIGHT, CONNECT_NOTICE_ZINDEX, FLOATING_TOP_MARGIN } from './layout-constants';
import { useWriteSeatTakeover } from './use-write-seat-takeover';
import { getSeatHolderTab, subscribeSeatHolderTab } from '../../plugins/mcp-bridge/rv-mcp-seat-holder-tab';
import { CONNECT_OPEN_PANEL_COMMAND } from './connect-commands';
import { commandRegistry } from './rv-command-registry';
import { pushWindow } from './window-stack';
import { ERROR, FS, ICON_SIZE, INK_HIGH, INK_MID, PANEL_SURFACE } from './shared-sx';
import { ISA_AMBER } from './isa-colors';

import type { WriteRefusedVerdict } from './connect-write-refused-watch';

type NoticeProps = UISlotProps & { verdict: WriteRefusedVerdict; variant: 'banner' | 'status' };

export default function ConnectWriteRefusedBanner({ token, ...props }: NoticeProps & { token: string }) {
  // One dismissal for both variants: closing the banner also keeps the quiet status line away that follows it.
  // The token carries holder, time and the refusal, so a new holder or a new refusal brings the notice back.
  const [dismissed, setDismissed] = useState('');
  const show = dismissed !== token;
  // Escape dismisses through the shared window stack (plan-2578 W8): one press
  // dismisses one thing, never while typing in a field.
  useEffect(() => {
    if (!show) return;
    return pushWindow({ id: 'connect-write-refused', kind: 'popover', layer: CONNECT_NOTICE_ZINDEX, context: 'shell', close: () => setDismissed(token) });
  }, [show, token]);
  return show ? <WriteSeatNotice {...props} onDismiss={() => setDismissed(token)} /> : null;
}

function WriteSeatNotice({ viewer, verdict, variant, onDismiss }: NoticeProps & { onDismiss?: () => void }) {
  const insets = useViewportInsets();
  // Sit below the floating top-left cluster (TopBar): reserve one chrome row, including touch
  // targets. On phones (xs) that cluster wraps to a second row, so reserve two there.
  const top = { xs: insets.top + 2 * BOTTOM_BAR_HEIGHT + FLOATING_TOP_MARGIN, sm: insets.top + BOTTOM_BAR_HEIGHT + FLOATING_TOP_MARGIN };
  const takeover = useWriteSeatTakeover(viewer);
  const isBanner = variant === 'banner';
  const time = verdict.since ? new Date(verdict.since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;
  // plan-2400: when CONNECT can say which TAB holds the seat, name it with its id and document; else the session text.
  const holderTab = useSyncExternalStore(subscribeSeatHolderTab, getSeatHolderTab);
  const holderName = holderTab ? `tab ${holderTab.tab}${holderTab.document ? ` (${holderTab.document})` : ''}` : verdict.holder;
  const holder = holderName ? ` (${holderName}${time ? `, since ${time}` : ''})` : '';
  return <Box data-ui-panel data-testid={isBanner ? 'connect-write-refused-banner' : 'connect-write-status-line'} role="status" aria-live="polite"
    sx={{ position: 'fixed', top, left: `calc(50% + ${(insets.left - insets.right) / 2}px)`, transform: 'translateX(-50%)', zIndex: CONNECT_NOTICE_ZINDEX,
      width: `min(560px, calc(100vw - ${insets.left + insets.right + 2 * FLOATING_TOP_MARGIN}px))`, boxSizing: 'border-box', pointerEvents: 'auto', display: 'flex',
      gap: 1, px: 1.5, py: 1, borderRadius: 1, bgcolor: PANEL_SURFACE, backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))', border: `1px solid ${isBanner ? ISA_AMBER : INK_MID}` }}>
    {isBanner ? <WarningAmberOutlined sx={{ color: ISA_AMBER, fontSize: ICON_SIZE.md }} />
      : <InfoOutlined sx={{ color: INK_MID, fontSize: ICON_SIZE.md }} />}
    <Box sx={{ minWidth: 0 }}>
      <Typography sx={{ fontSize: FS.body, color: INK_HIGH, overflowWrap: 'anywhere' }}>
        {isBanner ? `CONNECT is ignoring this tab's signals. Another browser tab or window controls this gateway${holder}. ${verdict.canTakeOver ? 'Close the other tab, or take over here.' : 'Close the other tab.'}`
          : holderName ? `Read-only. Live commissioning runs in ${holderName}${time ? ` since ${time}` : ''}.`
            : 'Read-only. Live commissioning runs in another session.'}
      </Typography>
      <Box sx={{ display: 'flex', gap: 1 }}>
        {verdict.canTakeOver && <Tooltip title={takeover.reason}><span>
          <Button sx={{ whiteSpace: 'nowrap' }} size="small" disabled={takeover.busy || takeover.enabled !== true} onClick={takeover.ask}>{isBanner ? 'Take over' : 'Take over write seat'}</Button>
        </span></Tooltip>}
        <Button sx={{ whiteSpace: 'nowrap' }} size="small" onClick={() => { void commandRegistry.execute(CONNECT_OPEN_PANEL_COMMAND, {}, { origin: 'ui', viewer }); }}>Show details</Button>
      </Box>
      {takeover.error && <Typography sx={{ fontSize: FS.label, color: ERROR }}>{takeover.error}</Typography>}
    </Box>
    {onDismiss && <IconButton size="small" aria-label={isBanner ? 'Close write refused notice' : 'Close read-only notice'} onClick={onDismiss} sx={{ color: INK_MID, alignSelf: 'flex-start' }}>
      <Close sx={{ fontSize: ICON_SIZE.sm }} />
    </IconButton>}
    <RvDialog open={takeover.confirmOpen} onClose={takeover.cancel} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: FS.body }}>Take over write seat?</DialogTitle>
      <DialogContent><Typography sx={{ fontSize: FS.body }}>The other session becomes read-only and is notified.</Typography></DialogContent>
      <DialogActions>
        <Button onClick={takeover.cancel}>Cancel</Button>
        <Tooltip title={takeover.reason}><span><Button disabled={takeover.busy || takeover.enabled !== true} onClick={takeover.confirm}>Take over</Button></span></Tooltip>
      </DialogActions>
    </RvDialog>
  </Box>;
}

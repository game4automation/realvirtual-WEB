// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Button, DialogActions, DialogContent, DialogTitle, Tooltip, Typography } from '@mui/material';
import { RvDialog } from './RvDialog';
import type { RVViewer } from '../rv-viewer';
import { connectSeatElsewhere, connectWriteSeatHoldMessage, expireConnectWriteSeatHold, getConnectWriteSeat, subscribeConnectWriteSeat } from './connect-write-seat';
import { useWriteSeatTakeover } from './use-write-seat-takeover';
import { ERROR, FS, INK_MID, WARN } from './shared-sx';

/** Seat recovery belongs to every gateway, including project-scoped gateways without file sync. */
export default function ConnectWriteSeatNotice({ viewer }: { viewer: RVViewer | null }) {
  const seat = useSyncExternalStore(subscribeConnectWriteSeat, getConnectWriteSeat);
  const { enabled, reason, busy, error, confirmOpen: open, ask, cancel, confirm: takeOver } = useWriteSeatTakeover(viewer);
  const [, setTick] = useState(0);
  const { holdUntil } = seat;
  useEffect(() => {
    if (holdUntil === null) return;
    if (holdUntil <= Date.now()) {
      expireConnectWriteSeatHold();
      return;
    }
    const interval = setInterval(() => {
      setTick(tick => tick + 1);
      if (holdUntil <= Date.now()) {
        clearInterval(interval);
        expireConnectWriteSeatHold();
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [holdUntil]);
  const now = Date.now();
  const remainingMs = seat.holdUntil === null ? 0 : Math.max(0, seat.holdUntil - now);
  const holding = remainingMs > 0;
  const holdMessage = holding ? connectWriteSeatHoldMessage(now - (seat.holdTakenOverAt ?? now), remainingMs) : null;
  const elsewhere = connectSeatElsewhere(seat);
  if (!elsewhere && !seat.failClosed && !holding) return null;

  return <Box data-testid="connect-write-seat-notice" sx={{ px: 1, pt: 1, display: 'flex', flexDirection: 'column', gap: 0.5, flexShrink: 0, minWidth: 0 }}>
    {seat.failClosed ? <Typography sx={{ fontSize: FS.label, color: ERROR }}>
      No session may write: the takeover could not restore the previous configuration.
    </Typography> : elsewhere ? <>
      <Typography sx={{ fontSize: FS.label, color: WARN, overflowWrap: 'anywhere' }}>
        {`Write seat in use by ${seat.holder}${seat.since ? ` since ${new Date(seat.since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}.`}
      </Typography>
      <Typography sx={{ fontSize: FS.label, color: INK_MID }}>This session is read-only.</Typography>
    </> : null}
    {holdMessage && <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{holdMessage}</Typography>}
    <Tooltip title={reason}><span>
      <Button variant="text" size="small" disabled={holding || busy || enabled !== true} onClick={ask}
        sx={{ fontSize: FS.label, textTransform: 'none', minWidth: 0, px: 0, py: 0 }}>
        Take over write seat
      </Button>
    </span></Tooltip>
    <RvDialog open={open} onClose={cancel} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: FS.body }}>Take over write seat?</DialogTitle>
      <DialogContent><Typography sx={{ fontSize: FS.body }}>
        {seat.failClosed ? 'Taking over restores write access for this session.' : 'The other session becomes read-only and is notified.'}
      </Typography></DialogContent>
      <DialogActions>
        <Button onClick={cancel}>Cancel</Button>
        <Tooltip title={reason}><span><Button disabled={holding || busy || enabled !== true} onClick={takeOver}>Take over</Button></span></Tooltip>
      </DialogActions>
    </RvDialog>
    {error && <Typography sx={{ fontSize: FS.label, color: ERROR, overflowWrap: 'anywhere' }}>{error}</Typography>}
  </Box>;
}

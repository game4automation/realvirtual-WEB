// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Button, DialogActions, DialogContent, DialogContentText, DialogTitle } from '@mui/material';
import { RvDialog } from './RvDialog';
import { useViewer } from '../../hooks/use-viewer';
import { useMultiuser } from '../../hooks/use-multiuser';
import type { MultiuserPluginAPI } from '../types/plugin-types';
import { HOSTED_CONSENT_TEXT } from '../multiuser/rv-mu-join-gate';

/** Shell-owned so a link can ask for consent while the panel is closed or hidden. */
export function MultiuserJoinDialog() {
  const viewer = useViewer();
  const pending = useMultiuser().pendingConfirmation;
  if (!pending) return null;
  const reject = () => viewer.getPlugin<MultiuserPluginAPI>('multiuser')?.rejectPendingJoin();
  return (
    <RvDialog open onClose={reject} maxWidth="xs" fullWidth
      aria-labelledby="rv-multiuser-join-title" aria-describedby="rv-multiuser-join-description"
      onKeyDown={event => event.stopPropagation()}>
      <DialogTitle id="rv-multiuser-join-title">Join session as viewer?</DialogTitle>
      <DialogContent>
        <DialogContentText id="rv-multiuser-join-description">
          {pending.kind === 'hosted' ? HOSTED_CONSENT_TEXT : pending.relayUrl
            ? `Connect to relay ${pending.relayUrl}?` : 'Join the session on this computer?'}
        </DialogContentText>
        <DialogContentText sx={{ mt: 1 }}>
          Joining reloads this document as a read-only follower view; leaving reloads it normally.
        </DialogContentText>
      </DialogContent>
      <DialogActions>
        <Button autoFocus onClick={reject}>Cancel</Button>
        <Button variant="contained" onClick={() => viewer.getPlugin<MultiuserPluginAPI>('multiuser')?.confirmPendingJoin()}>Join session</Button>
      </DialogActions>
    </RvDialog>
  );
}

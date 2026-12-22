// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ProjectCodeConsentDialog — the one-time prompt in front of a project's own
 * native code (plan-718 stage 2b.3, R8).
 *
 * Mounted once in HMIShell, like ForceConfirmDialog. Two differences from that
 * dialog, both deliberate:
 *
 *  - Mounting REGISTERS the host. `requestProjectCodeConsent` denies when no
 *    host is mounted, so a headless embed cannot end up waiting on a dialog that
 *    will never render — nor running the code because nobody asked.
 *  - Known projects keep their decision. An unknown remote source can only
 *    be allowed for the current opening.
 */

import { useEffect } from 'react';
import {
  Button,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
} from '@mui/material';
import { GppMaybe } from '@mui/icons-material';
import { answerCodeConsent, registerCodeConsentHost, usePendingCodeConsent } from '../project/rv-code-consent';
import { RvDialog } from './RvDialog';

export function ProjectCodeConsentDialog() {
  const request = usePendingCodeConsent();
  const pending = request?.kind === 'project' ? request : null;

  useEffect(() => registerCodeConsentHost('project'), []);

  const answer = (granted: boolean) => {
    if (pending) answerCodeConsent(pending.id, granted);
  };

  return (
    <RvDialog
      open={pending !== null}
      onClose={() => answer(false)}
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 14, fontWeight: 600 }}>
        <GppMaybe sx={{ color: '#ffb300' }} />
        Run this project&apos;s code?
      </DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13 }} component="div">
          The project <strong>{pending?.projectName || pending?.projectId}</strong> contains
          executable code (<code>{pending?.scriptRef}</code>). It runs with the same rights as
          the viewer itself — it is not sandboxed.
          <br /><br />
          Only allow this for projects from a source you trust. Without your consent the project
          still opens; only its own code stays off.
        </DialogContentText>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button
          size="small"
          onClick={() => answer(false)}
          sx={{ textTransform: 'none', mr: 'auto' }}
        >
          Don&apos;t run
        </Button>
        <Button
          size="small"
          variant="contained"
          color="warning"
          onClick={() => answer(true)}
          sx={{ textTransform: 'none' }}
        >
          Allow for this project
        </Button>
      </DialogActions>
    </RvDialog>
  );
}

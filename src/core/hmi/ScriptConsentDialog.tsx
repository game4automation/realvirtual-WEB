// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalViewer } from '../../hooks/use-viewer';
import {
  Button, Checkbox, DialogActions, DialogContent, DialogContentText,
  DialogTitle, FormControlLabel,
} from '@mui/material';
import {
  answerCodeConsent, registerCodeConsentHost, usePendingCodeConsent,
} from '../project/rv-code-consent';
import { RvDialog } from './RvDialog';

/** Independent of workspace mode, commissioning trust and script-editor visibility. */
export function ScriptConsentDialog({ registerHost = true }: { registerHost?: boolean } = {}) {
  const viewer = useOptionalViewer();
  const request = usePendingCodeConsent(viewer);
  const pending = request && request.kind !== 'project' ? request : null;
  const attaching = pending?.kind === 'live-attach';
  const script = pending?.kind === 'script' ? pending : null;
  const [always, setAlways] = useState(false);
  const paper = useRef<HTMLDivElement>(null);
  // MUI mounts the paper through a portal after the request effect can run.
  // Focus on attachment too, without moving focus on checkbox re-renders.
  const attachPaper = useCallback((element: HTMLDivElement | null) => {
    paper.current = element;
    element?.focus();
  }, []);
  useEffect(() => registerHost ? registerCodeConsentHost('script', viewer) : undefined, [registerHost, viewer]);
  useEffect(() => { setAlways(false); paper.current?.focus(); }, [pending?.id]);
  const answer = (granted: boolean | 'stop') => {
    if (pending) answerCodeConsent(pending.id, granted, granted && always, viewer);
  };
  return (
    <RvDialog
      open={pending !== null}
      onClose={() => answer(false)}
      aria-labelledby="rv-script-consent-title"
      aria-describedby="rv-script-consent-description"
      maxWidth="xs"
      fullWidth
      PaperProps={{ ref: attachPaper, tabIndex: -1 }}
      onKeyDown={(event) => {
        // Viewer shortcuts must not run behind a security question. MUI owns
        // Tab containment; Enter activates only the explicitly focused button.
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); answer(false); }
        if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) event.preventDefault();
      }}
    >
      <DialogTitle id="rv-script-consent-title">{attaching ? 'Connect with scripts running?' : 'Run scripts?'}</DialogTitle>
      <DialogContent>
        <DialogContentText id="rv-script-consent-description">
          {attaching ? <>This model is running untrusted scripts. Connecting it to a controller lets scripts write signals to the machine.</>
            : <>This model contains {script?.count ?? 0} scripts from {script?.origin ?? 'an unknown origin'}.
              {script?.connected
                ? <> This model is connected to a controller. Scripts can write signals to the machine.</>
                : <> Run them?<br />Scripts run inside a sandbox in this tab.</>}
            </>}
        </DialogContentText>
        {script?.origin && !script.connected && (
          <FormControlLabel
            control={<Checkbox checked={always} onChange={(_, checked) => setAlways(checked)} />}
            label={`Always for ${script.origin}`}
          />
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={() => answer(false)}>{attaching ? 'Cancel' : "Don't run"}</Button>
        {attaching && <Button onClick={() => answer('stop')}>Connect and stop scripts</Button>}
        <Button onClick={() => answer(true)} variant="contained">{attaching ? 'Connect and keep scripts running' : 'Run'}</Button>
      </DialogActions>
    </RvDialog>
  );
}

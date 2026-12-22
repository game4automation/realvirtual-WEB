// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createRoot } from 'react-dom/client';
import { Alert, Button, DialogContent, ThemeProvider } from '@mui/material';
import { RvDialog } from '../hmi/RvDialog';
import { rvDarkTheme } from '../hmi/theme';

/** Called before consuming the response body, while the viewer is still booting. */
export function confirmLargeShare(bytes: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const finish = (open: boolean) => {
      signal.removeEventListener('abort', cancel);
      root.unmount();
      host.remove();
      resolve(open);
    };
    const cancel = () => finish(false);
    signal.addEventListener('abort', cancel, { once: true });
    root.render(
      <ThemeProvider theme={rvDarkTheme}>
        <RvDialog open title="Large model" maxWidth="xs" onClose={cancel} actions={<>
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="contained" onClick={() => finish(true)}>Open anyway</Button>
        </>}>
          <DialogContent>
            <Alert severity="warning">
              This model is {Math.ceil(bytes / (1024 * 1024))} MB. It may not open on a phone. We recommend opening it on a desktop.
            </Alert>
          </DialogContent>
        </RvDialog>
      </ThemeProvider>,
    );
  });
}

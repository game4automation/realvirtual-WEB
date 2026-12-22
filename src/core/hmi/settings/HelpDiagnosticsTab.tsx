// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { OpenSourceLicensesLink } from '../OpenSourceLicensesLink';
import { reloadLabel, reloadViewer } from '../viewer-reload';
import { formatVersionFull } from '../../rv-version';
import { getConnectSnapshot } from '../connect-state';

const DiagnosticsDialog = lazy(() => import('../DiagnosticsDialog').then(m => ({ default: m.DiagnosticsDialog })));

export function HelpDiagnosticsTab({ stages = typeof __RV_STAGES__ === 'undefined' ? {} : __RV_STAGES__ }: { stages?: Record<string, 'development' | 'beta' | 'stable'> } = {}) {
  const [open, setOpen] = useState(false);
  const connect = getConnectSnapshot();
  const beta = Object.entries(stages).filter(([, stage]) => stage === 'beta');
  const connectVersion = connect.serverVersion
    ? `${connect.serverVersion}${connect.serverBuild ? ` (build ${connect.serverBuild})` : ''}` : 'Not available';
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, p: 1 }}>
      <Typography sx={{ fontSize: 13, color: 'text.primary' }}>realvirtual {formatVersionFull()}</Typography>
      <Typography sx={{ fontSize: 11, color: 'text.secondary', fontFamily: 'monospace' }}>
        CONNECT {connectVersion}
      </Typography>
      <OpenSourceLicensesLink />
      {beta.length > 0 && <Box sx={{ fontSize: 11, color: 'text.secondary' }}>
        Beta features in this build
        {beta.map(([id]) => <div key={id}>{id}</div>)}
      </Box>}
      <Button variant="contained" size="small" onClick={() => setOpen(true)} sx={{ alignSelf: 'flex-start' }}>
        Save diagnostics…
      </Button>
      <Button variant="outlined" size="small" onClick={reloadViewer} sx={{ alignSelf: 'flex-start' }}>
        {reloadLabel()}
      </Button>
      {open && (
        <Suspense fallback={null}>
          <DiagnosticsDialog open onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </Box>
  );
}

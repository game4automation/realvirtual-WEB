// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { trustedCodeSources, subscribeTrustedCodeSources } from '../../project/rv-trusted-code-sources';
import { Button, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import {
  resetCodeConsent, scriptConsentOrigins, scriptOriginConsentKey, useCodeConsentRevision,
} from '../../project/rv-code-consent';

export function ScriptConsentList() {
  useCodeConsentRevision();
  const origins = scriptConsentOrigins();
  const sources = useSyncExternalStore(subscribeTrustedCodeSources, trustedCodeSources);
  return (
    <>
      <Typography variant="subtitle2">Trusted sources (no prompt)</Typography>
      {sources.length ? sources.map(source => <Typography key={source} sx={{ overflowWrap: 'anywhere' }}>{source}</Typography>)
        : <Typography>No trusted sources</Typography>}
      <Typography variant="body2">Applies to exact sandboxed code previously inventoried from these sources in this tab.</Typography>
      <Typography variant="subtitle2">Explicit script consent</Typography>
      {origins.length === 0 ? <Typography>No explicit origins allowed</Typography> : (
        <Table size="small" aria-label="Allowed script origins">
          <TableHead><TableRow><TableCell>Origin</TableCell><TableCell>Date</TableCell><TableCell /></TableRow></TableHead>
          <TableBody>
            {origins.map(({ origin, at }) => (
              <TableRow key={origin}>
                <TableCell sx={{ overflowWrap: 'anywhere' }}>{origin}</TableCell>
                <TableCell>{new Date(at).toLocaleDateString()}</TableCell>
                <TableCell><Button aria-label={`Remove ${origin}`} onClick={() => resetCodeConsent(scriptOriginConsentKey(origin))}>Remove</Button></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}

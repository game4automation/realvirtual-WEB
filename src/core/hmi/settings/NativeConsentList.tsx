// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useSyncExternalStore } from 'react';
import { Box, Button, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { useOptionalViewer } from '../../../hooks/use-viewer';
import { listGrants, nativeGrants, revokeGrant } from '../../project/rv-native-grants';
import { nativeConsentRevision, subscribeNativeConsent } from '../../project/rv-native-consent-events';

export function NativeConsentList() {
  useSyncExternalStore(subscribeNativeConsent, nativeConsentRevision, nativeConsentRevision);
  const viewer = useOptionalViewer();
  const keys = listGrants(), labels = nativeGrants.grantLabels();
  const rows = new Map<string, { label: string; at?: number; keys: string[] }>();
  for (const key of keys) {
    const data = labels[key], label = data?.label ?? 'Model';
    const id = JSON.stringify([label, data?.at]);
    const row = rows.get(id) ?? { label, at: data?.at, keys: [] };
    row.keys.push(key); rows.set(id, row);
  }
  return <Box sx={{ mt: 2 }}>
    <Typography variant="subtitle2">Native code approvals</Typography>
    <Typography>Revoking takes effect the next time a document opens. Approvals in an already open session stay unchanged.</Typography>
    {viewer && <Button disabled={viewer.documentOpenId <= 0} onClick={() => nativeGrants.reviewConsent(viewer.documentOpenId)}>Review native code…</Button>}
    {keys.length === 0 ? <Typography>No native code approvals</Typography> : <>
      <Table size="small" aria-label="Native code approvals">
        <TableHead><TableRow><TableCell>Model / document</TableCell><TableCell>Hashes</TableCell><TableCell>Date</TableCell><TableCell /></TableRow></TableHead>
        <TableBody>{[...rows].map(([id, row]) => <TableRow key={id}>
          <TableCell sx={{ overflowWrap: 'anywhere' }}>{row.label}</TableCell><TableCell>{row.keys.length}</TableCell>
          <TableCell>{row.at ? new Date(row.at).toLocaleDateString() : 'Unknown'}</TableCell>
          <TableCell><Button aria-label={`Revoke ${row.label}`} onClick={() => row.keys.forEach(revokeGrant)}>Revoke</Button></TableCell>
        </TableRow>)}</TableBody>
      </Table>
      <Button onClick={() => keys.forEach(revokeGrant)}>Revoke all</Button>
    </>}
  </Box>;
}

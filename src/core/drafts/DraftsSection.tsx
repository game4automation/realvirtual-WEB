// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useState } from 'react';
import { Alert, Box, Button, ButtonBase, Stack, Typography } from '@mui/material';
import { openWorkspaceDefaultBackend } from '../project/rv-workspace-default';
import type { RvDocumentEntry } from '../project/rv-project-types';
import { ProjectSectionHeader } from '../hmi/projects/ProjectsList';
import { FS } from '../hmi/shared-sx';
import { draftRowsOf } from './drafts-verbs';

export function DraftsSection({ onOpen, busy }: { onOpen(id: string): void; busy: boolean }) {
  const [rows, setRows] = useState<RvDocumentEntry[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const read = () => { void openWorkspaceDefaultBackend({ requestPersistence: false }).readManifest()
      .then(manifest => { if (active) setRows(draftRowsOf(manifest)); })
      .catch(e => { if (active) setError(String(e)); }); };
    read();
    window.addEventListener('storage', read);
    return () => { active = false; window.removeEventListener('storage', read); };
  }, []);
  if (!rows.length && !error) return null;
  return <Box data-testid="drafts-section">
    <ProjectSectionHeader label="Drafts" />
    {error && <Alert severity="error">{error}</Alert>}
    <Stack spacing={1}>
      {rows.map(row => <Box key={row.id} sx={{
        display: 'flex', alignItems: 'stretch', minWidth: 0,
        borderRadius: 1, border: '1px solid', borderColor: 'divider',
        bgcolor: 'action.hover',
      }}>
        <ButtonBase disabled={busy} onClick={() => onOpen(row.id)} sx={{
          flex: 1, minWidth: 0, textAlign: 'left', justifyContent: 'flex-start',
          pl: 2, pr: 1, py: 1.5, borderRadius: 'inherit',
          '&:hover': { bgcolor: 'action.hover' },
        }}>
          <Box sx={{ minWidth: 0 }}>
            <Typography noWrap sx={{ fontSize: FS.title, fontWeight: 600, lineHeight: 1.3 }}>{row.name}</Typography>
            <Typography noWrap sx={{ fontSize: FS.label, color: 'text.disabled', mt: 0.25 }}>
              Drafts · Browser project
            </Typography>
          </Box>
        </ButtonBase>
        <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0, pr: 1 }}>
          <Button disabled={busy} onClick={() => onOpen(row.id)} sx={{ textTransform: 'none' }}>Open</Button>
        </Box>
      </Box>)}
    </Stack>
  </Box>;
}

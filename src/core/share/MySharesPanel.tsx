// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useCallback, useState } from 'react';
import { Box, IconButton, Stack, Tooltip, Typography } from '@mui/material';
import { DeleteOutline, HourglassBottom } from '@mui/icons-material';

import { loadMyShares, deleteShare, type MyShareEntry } from './rv-share-upload';
import { describeShareApiError } from './rv-share-session';

export interface MySharesPanelProps {
  /** Notified after a successful deletion, e.g. to refresh a surrounding view. */
  onDeleted?: (id: string) => void;
}

export function MySharesPanel({ onDeleted }: MySharesPanelProps) {
  const [entries, setEntries] = useState<MyShareEntry[]>(loadMyShares);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const handleDelete = useCallback(async (entry: MyShareEntry) => {
    const { id, deleteKey } = entry;
    setDeleting(id);
    setError(null);
    try {
      await deleteShare(id, deleteKey);
      // Drop it locally rather than re-listing: the sender asked for it to be
      // gone and should see it gone, not a spinner.
      setEntries(prev => (prev ?? []).filter(e => e.id !== id));
      onDeleted?.(id);
    } catch (e) {
      setError(describeShareApiError(e));
    } finally {
      setDeleting(null);
    }
  }, [onDeleted]);

  return (
    <Box data-testid="my-shares">
      {error && (
        <Typography sx={{ fontSize: 12, color: 'error.main', mb: 1 }} data-testid="my-shares-error">
          {error}
        </Typography>
      )}

      {entries.length === 0 && !error && (
        <Typography sx={{ fontSize: 13, color: 'text.secondary' }} data-testid="my-shares-empty">
          You have not shared anything yet.
        </Typography>
      )}

      <Stack divider={<Box sx={{ height: '1px', bgcolor: 'divider' }} />}>
        {entries.map(entry => (
          <Stack
            key={entry.id}
            direction="row"
            alignItems="center"
            spacing={1}
            sx={{ py: 0.75 }}
            data-testid={`my-share-${entry.id}`}
          >
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography
                sx={{
                  fontSize: 13,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: Date.parse(entry.expiresAt) <= Date.now() ? 'text.disabled' : 'text.primary',
                }}
              >
                {entry.name}{Date.parse(entry.expiresAt) <= Date.now() ? ' (expired)' : ''}
              </Typography>
              {entry.expiresAt && (
                <Stack direction="row" spacing={0.5} alignItems="center">
                  <HourglassBottom sx={{ fontSize: 12, opacity: 0.5 }} />
                  <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>
                    expires on {formatDate(entry.expiresAt)}
                  </Typography>
                </Stack>
              )}
            </Box>

            <Tooltip title="Delete now">
              <span>
                <IconButton
                  size="small"
                  disabled={deleting === entry.id}
                  onClick={() => void handleDelete(entry)}
                  data-testid={`my-share-delete-${entry.id}`}
                  aria-label={`Delete ${entry.name}`}
                >
                  <DeleteOutline sx={{ fontSize: 16 }} />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
        ))}
      </Stack>
    </Box>
  );
}

function formatDate(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toLocaleDateString();
}

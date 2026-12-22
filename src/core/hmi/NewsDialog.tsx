// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Presentational news dialog, loaded when the queue host has news to show. */

import { useCallback, useState } from 'react';
import {
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  Link,
  Typography,
} from '@mui/material';
import type { NewsItem } from '../news-store';
import { parseSafeMarkdown } from './safe-markdown';
import { isSafeHttpUrl } from '../engine/rv-external-url';
import { SafeMarkdown } from './SafeMarkdown';
import { RvDialog } from './RvDialog';
export { NewsDialogHost, type NewsDialogHostProps } from './NewsDialogHost';

export interface NewsDialogProps {
  items: readonly NewsItem[];
  onSeen: (id: string) => void;
}

/** Renders a queue without knowing where it was fetched or how seen state is persisted. */
export function NewsDialog({ items, onSeen }: NewsDialogProps) {
  const [remaining, setRemaining] = useState<readonly NewsItem[]>(() => [...items]);
  const [total] = useState(items.length);
  const [dismissed, setDismissed] = useState(false);
  const current = remaining[0];
  const completed = total - remaining.length;

  const acknowledgeAndContinue = useCallback(() => {
    if (!current) return;
    onSeen(current.id);
    setRemaining((value) => value.slice(1));
  }, [current, onSeen]);

  const acknowledgeAndClose = useCallback(() => {
    if (!current) return;
    onSeen(current.id);
    setDismissed(true);
  }, [current, onSeen]);

  const handleClose = useCallback(() => {
    acknowledgeAndClose();
  }, [acknowledgeAndClose]);

  return (
    <RvDialog
      open={!dismissed && !!current}
      onClose={handleClose}
      aria-labelledby="rv-news-dialog-title"
      aria-describedby="rv-news-dialog-description"
      maxWidth="sm"
      fullWidth
      slotProps={{
        backdrop: { sx: { bgcolor: 'rgba(0,0,0,0.6)' } },
        paper: {
          elevation: 0,
          sx: {
            maxHeight: '88dvh',
            borderRadius: '4px',
            bgcolor: 'rgba(30,30,30,0.78)',
            backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))',
            border: '1px solid rgba(255,255,255,0.08)',
            backgroundImage: 'none',
            boxShadow: 'none',
          },
        },
      }}
    >
      {current && (
        <>
          <DialogTitle
            sx={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 1,
              py: 1.5,
              pr: 6,
            }}
          >
            <Box
              aria-hidden="true"
              sx={{
                width: 7,
                height: 7,
                borderRadius: '50%',
                bgcolor: '#4fc3f7',
                mt: 0.75,
                flex: '0 0 auto',
              }}
            />
            <Box sx={{ minWidth: 0 }}>
              <Typography
                aria-hidden="true"
                variant="caption"
                sx={{ display: 'block', color: 'text.secondary', fontSize: 11, lineHeight: 1.3 }}
              >
                New in realvirtual
              </Typography>
              <Typography
                component="span"
                sx={{ color: 'text.primary', fontSize: 14, fontWeight: 600, lineHeight: 1.4 }}
              >
                {current.title}
              </Typography>
            </Box>
            {/* The X is RvDialog's ("Close", W12): it runs handleClose = acknowledge and close. */}
          </DialogTitle>

          <DialogContent
            dividers
            data-testid="news-dialog-content"
            sx={{
              overflowY: 'auto',
              maxHeight: '60dvh',
              borderColor: 'rgba(255,255,255,0.08)',
              py: 2,
            }}
          >
            <Box id="rv-news-dialog-description">
              <SafeMarkdown blocks={parseSafeMarkdown(current.body)} />
            </Box>
            {current.link && isSafeHttpUrl(current.link) && (
              <Link
                href={current.link}
                target="_blank"
                rel="noopener noreferrer"
                sx={{ display: 'inline-flex', mt: 1.5, fontSize: 13, fontWeight: 600 }}
              >
                Learn more
              </Link>
            )}
          </DialogContent>

          <DialogActions sx={{ justifyContent: 'space-between', px: 2, py: 1.25 }}>
            <Typography sx={{ color: 'text.secondary', fontFamily: 'monospace', fontSize: 11 }}>
              {completed + 1} of {total}
            </Typography>
            <Button
              autoFocus
              variant="contained"
              size="small"
              onClick={remaining.length > 1 ? acknowledgeAndContinue : acknowledgeAndClose}
              sx={{
                bgcolor: '#4fc3f7',
                color: '#0b0f12',
                borderRadius: '4px',
                textTransform: 'none',
                fontWeight: 600,
                '&:hover': { bgcolor: '#75d1f9' },
              }}
            >
              {remaining.length > 1 ? 'Next' : 'Close'}
            </Button>
          </DialogActions>
        </>
      )}
    </RvDialog>
  );
}

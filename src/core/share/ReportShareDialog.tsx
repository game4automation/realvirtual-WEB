// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import {
  Alert, Button, DialogActions, DialogContent, DialogTitle, MenuItem, Stack, TextField,
} from '@mui/material';
import { RvDialog } from '../hmi/RvDialog';
import { SHARE_REPORT_REASONS, type ShareReportReason } from './rv-share-links';
import { describeShareApiError, reportShare } from './rv-share-session';

export interface ReportShareDialogProps {
  shareId: string;
  onClose: () => void;
}

const REASON_LABELS: Record<ShareReportReason, string> = {
  illegal: 'Illegal content',
  malware: 'Malware',
  copyright: 'Copyright infringement',
  other: 'Other',
};

/** Mounted on demand by the receiver card host. */
export function ReportShareDialog({ shareId, onClose }: ReportShareDialogProps) {
  const [reason, setReason] = useState<ShareReportReason>('illegal');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy || sent) return;
    setBusy(true);
    setError(null);
    try {
      await reportShare(shareId, { reason, ...(message.trim() ? { message: message.trim() } : {}) });
      setSent(true);
    } catch (e) {
      setError(describeShareApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <RvDialog open onClose={onClose} forcedReason={busy ? 'running-operation' : undefined} maxWidth="xs" fullWidth aria-labelledby="report-share-title">
      <DialogTitle id="report-share-title">Report this model</DialogTitle>
      <DialogContent>
        {sent ? <Alert severity="success" role="status">Thank you. Your report has been submitted.</Alert> : (
          <Stack component="form" id="report-share-form" spacing={2} sx={{ pt: 1 }}
            onSubmit={event => { event.preventDefault(); void submit(); }}>
            {error && <Alert severity="error">{error}</Alert>}
            <TextField select label="Reason" value={reason} disabled={busy}
              onChange={event => setReason(event.target.value as ShareReportReason)}>
              {SHARE_REPORT_REASONS.map(value => <MenuItem key={value} value={value}>{REASON_LABELS[value]}</MenuItem>)}
            </TextField>
            <TextField label="Message (optional)" value={message} multiline minRows={3} disabled={busy}
              onChange={event => setMessage(event.target.value.slice(0, 500))}
              slotProps={{ htmlInput: { maxLength: 500 } }} helperText={`${message.length}/500 characters`} />
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{sent ? 'Close' : 'Cancel'}</Button>
        {!sent && <Button type="submit" form="report-share-form" disabled={busy} variant="contained">
          {busy ? 'Sending...' : 'Send report'}
        </Button>}
      </DialogActions>
    </RvDialog>
  );
}

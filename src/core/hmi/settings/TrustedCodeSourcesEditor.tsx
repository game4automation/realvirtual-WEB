// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useState, useSyncExternalStore } from 'react';
import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material';
import {
  DEFAULT_TRUSTED_CODE_SOURCES, setTrustedCodeSources, subscribeTrustedCodeSources,
  trustedCodeSources, validateTrustedCodeOrigin,
} from '../../project/rv-trusted-code-sources';

export function TrustedCodeSourcesEditor() {
  const origins = useSyncExternalStore(subscribeTrustedCodeSources, trustedCodeSources);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  function save(next: readonly string[]) {
    try { setTrustedCodeSources(next); setError(''); return true; }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); return false; }
  }
  function add() {
    try { if (save([...origins, validateTrustedCodeOrigin(input)])) setInput(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  return <Stack spacing={1}>
    <Typography variant="subtitle2">Trusted code sources</Typography>
    <Typography variant="body2">
      Sandboxed scripts and generators contained in GLBs loaded directly from these origins run without a prompt.
      Trust covers every path on the origin, including uploads and proxies. Whoever controls a source can supply code.
      Removing a source revokes its code evidence for subsequent loads. Native generators and project scripts keep their separate consent.
    </Typography>
    {origins.map(origin => <Stack key={origin} direction="row" spacing={1} alignItems="center">
      <Typography sx={{ flex: 1, overflowWrap: 'anywhere' }}>{origin}</Typography>
      <Button aria-label={`Remove trusted source ${origin}`} onClick={() => save(origins.filter(value => value !== origin))}>Remove</Button>
    </Stack>)}
    <Box component="form" onSubmit={event => { event.preventDefault(); add(); }}>
      <Stack direction="row" spacing={1}>
        <TextField fullWidth size="small" label="Origin" placeholder="https://library.example.com"
          value={input} onChange={event => setInput(event.target.value)} />
        <Button type="submit" disabled={!input.trim()}>Add</Button>
      </Stack>
    </Box>
    <Button onClick={() => save(DEFAULT_TRUSTED_CODE_SOURCES)}>Restore defaults</Button>
    {error && <Alert severity="error">{error}</Alert>}
  </Stack>;
}

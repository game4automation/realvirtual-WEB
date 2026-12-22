// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button, DialogActions, DialogContent, DialogTitle, MenuItem, TextField } from '@mui/material';
import { RvDialog } from './RvDialog';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../rv-viewer';
import { getBuiltinConnectionTypes, getConnectionSystem } from '../engine/rv-connection-registry';
import { commandRegistry } from './rv-command-registry';
import { ensureConnectionCommandsRegistered } from './connection-commands';
import { connectionAddressOfInput } from './connection-actions';
import { getSceneStore } from './scene/scene-store-ref';
import { rvDarkTheme } from './theme';
import { FS } from './shared-sx';

export function openConnectionAddDialog(viewer: RVViewer, source: string): void {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const root = createRoot(element);
  const close = () => { setTimeout(() => { root.unmount(); element.remove(); }, 0); };
  root.render(<ThemeProvider theme={rvDarkTheme}>
    <ConnectionAddDialog viewer={viewer} source={source} onClose={close} />
  </ThemeProvider>);
}

export function ConnectionAddDialog({ viewer, source, onClose }: {
  viewer: RVViewer; source: string; onClose: () => void;
}) {
  const [target, setTarget] = useState('');
  const [type, setType] = useState('StopOnExit');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [owner] = useState(() => ({ registry: viewer.registry, model: viewer.currentModelRoot, store: getSceneStore() }));
  const types = [...new Set([...getBuiltinConnectionTypes(), ...getConnectionSystem().allTypes()].map(t => t.type))];
  // A pending form belongs to its original document, even if ids also exist in the next one.
  const current = () => viewer.registry === owner.registry && viewer.currentModelRoot === owner.model
    && getSceneStore() === owner.store;
  useEffect(() => viewer.on('model-cleared', onClose), [viewer, onClose]);
  const submit = async () => {
    if (busy) return;
    if (!current()) { setError('The document has changed'); return; }
    setBusy(true);
    ensureConnectionCommandsRegistered();
    const result = await commandRegistry.execute('connection.add', {
      source, target: connectionAddressOfInput(viewer, target), type,
    }, { origin: 'ui', viewer });
    setBusy(false);
    if (result.ok) onClose(); else setError(result.reason);
  };
  return <RvDialog open onClose={onClose} forcedReason={busy ? 'running-operation' : undefined} maxWidth="xs" fullWidth aria-labelledby="connection-add-title">
    <DialogTitle id="connection-add-title" sx={{ fontSize: FS.title }}>Add connection</DialogTitle>
    <DialogContent>
      <TextField select fullWidth label="Type" value={type} size="small" margin="dense"
        disabled={busy} onChange={e => setType(e.target.value)}>
        {types.map(name => <MenuItem key={name} value={name}>{name}</MenuItem>)}
      </TextField>
      <TextField autoFocus fullWidth label="Target" placeholder="Node address or exact node path" size="small" margin="dense"
        value={target} disabled={busy} error={!!error} helperText={error || undefined}
        onChange={e => { setTarget(e.target.value); setError(''); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }} />
    </DialogContent>
    <DialogActions>
      <Button onClick={onClose} disabled={busy}>Cancel</Button>
      <Button onClick={() => { void submit(); }} disabled={busy || !target.trim()}>Add connection</Button>
    </DialogActions>
  </RvDialog>;
}

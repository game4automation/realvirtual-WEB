// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** A model-only type change. Both the impact list and the refusal come from the command. */
import { useEffect, useState } from 'react';
import { Box, Button, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { RvDialog } from './RvDialog';
import { commandRegistry } from './rv-command-registry';
import type { SignalSetTypeArgs, SignalSetTypePreview } from './editor-command-descriptors';
import { describeSignalType } from './rv-plc-signal-inspector';
import { FS, INK_LOW, MONO, WARN } from './shared-sx';

interface Props {
  viewer: RVViewer;
  path: string;
  type: string;
  onClose: () => void;
}

export function SignalTypeChangeDialog({ viewer, path, type, onClose }: Props) {
  const [preview, setPreview] = useState<SignalSetTypePreview>();
  const [error, setError] = useState<string>();
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    let current = true;
    setPreview(undefined);
    setError(undefined);
    const args: SignalSetTypeArgs = { path, type, dryRun: true };
    void commandRegistry.execute<SignalSetTypePreview>('editor.signalSetType', args, { viewer, origin: 'ui' })
      .then(result => {
        if (!current) return;
        if (result.ok) setPreview(result.value);
        else setError(result.reason);
      });
    return () => { current = false; };
  }, [viewer, path, type]);

  async function apply() {
    if (!preview || applying) return;
    setApplying(true);
    setError(undefined);
    const args: SignalSetTypeArgs = { path, type, dryRun: false };
    const result = await commandRegistry.execute('editor.signalSetType', args, { viewer, origin: 'ui' });
    if (result.ok) onClose();
    else {
      setError(result.reason);
      setApplying(false);
    }
  }

  return <RvDialog open onClose={onClose} forcedReason={applying ? 'running-operation' : undefined}
    maxWidth="sm" fullWidth>
    <DialogTitle sx={{ fontSize: FS.title, fontWeight: 600 }}>Change signal type</DialogTitle>
    <DialogContent sx={{ fontSize: FS.label, overflowWrap: 'anywhere' }}>
      {preview ? <>
        <Typography sx={{ fontSize: FS.label, fontWeight: 600, mb: 1 }}>
          {describeSignalType(preview.from)} → {describeSignalType(preview.to)}
        </Typography>
        Bindings keep their CONNECT type:
        {preview.bindings.length === 0 && ' —'}
        {preview.bindings.map(({ interfaceId, topic, connectType }) =>
          <Box key={JSON.stringify([interfaceId, topic])} sx={{ fontFamily: MONO }}>
            {interfaceId}{topic && ` · ${topic}`} ({connectType})
          </Box>)}
        {preview.bindings.length > 0 && <Box sx={{ color: INK_LOW }}>
          Retype with Bind… or Fill — the model type wins
        </Box>}
        <Box sx={{ mt: 1 }}>Slots that will no longer accept it:{preview.slots.length === 0 && ' —'}</Box>
        {preview.slots.map(slot => <Box key={JSON.stringify([slot.path, slot.component, slot.field])}>
          <Box component="span" sx={{ fontFamily: MONO }}>{slot.path} · {slot.component}.{slot.field}</Box> — {slot.reason}
        </Box>)}
        <Box sx={{ mt: 1 }}>Nothing is removed. One undo step.</Box>
      </> : !error && 'Loading preview…'}
      {error && <Box role="alert" sx={{ color: WARN }}>{error}</Box>}
    </DialogContent>
    <DialogActions>
      <Button size="small" onClick={onClose} disabled={applying}>Cancel</Button>
      <Button size="small" variant="contained" disabled={!preview || applying} onClick={() => void apply()}>
        Apply
      </Button>
    </DialogActions>
  </RvDialog>;
}

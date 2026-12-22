// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Box, Button, FormControl, InputLabel, MenuItem, Select, TextField, Tooltip, Typography } from '@mui/material';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { commandRegistry } from './rv-command-registry';
import { ensureC4CommandsRegistered } from './c4-command-descriptors';
import { useCommandView } from './rv-command-view';
import { getConnectSnapshot, subscribeConnectStore, type ModbusSettings } from './connect-store';
import { codesys4ConnectionRefusal, type Codesys4SourceStatus } from './connect-codesys4-source';

/** Only explicit Apply changes the gateway map; polling is read-only and stops with the editor. */
export function Codesys4SourceFields({ interfaceId, value, onChange, onApplied }: {
  interfaceId: string;
  value: ModbusSettings['projectSource'];
  onChange: (source: ModbusSettings['projectSource']) => void;
  onApplied: () => Promise<void>;
}) {
  ensureC4CommandsRegistered();
  const viewer = useOptionalViewer();
  const snapshot = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const labelId = useId();
  const [status, setStatus] = useState<Codesys4SourceStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const applyAbort = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const projectMode = value != null;
  const connectionReason = codesys4ConnectionRefusal();

  useEffect(() => () => { generation.current++; applyAbort.current?.abort(); }, [interfaceId, snapshot.serverUrl]);
  useEffect(() => { setBusy(false); setError(null); }, [interfaceId, snapshot.serverUrl, projectMode]);
  useEffect(() => {
    setStatus(null); setStatusError(null);
    if (!projectMode || connectionReason || busy) return;
    ensureC4CommandsRegistered();
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      try {
        const result = await commandRegistry.execute('connect.codesys4SourceStatus', { interfaceId }, {
          origin: 'ui', viewer: viewer ?? undefined, signal: abort.signal,
        });
        if (!abort.signal.aborted) {
          if (!result.ok) throw new Error(result.reason);
          setStatus(result.value as Codesys4SourceStatus); setStatusError(null);
        }
      } catch (err) {
        if (!abort.signal.aborted) setStatusError(err instanceof Error ? err.message : 'Could not read the project source.');
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => { void poll(); }, 2000);
      }
    };
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [interfaceId, snapshot.serverUrl, projectMode, connectionReason, busy, viewer]);

  const apply = async (): Promise<void> => {
    ensureC4CommandsRegistered();
    const ticket = generation.current;
    const abort = new AbortController();
    applyAbort.current = abort;
    setBusy(true); setError(null);
    try {
      const result = await commandRegistry.execute('connect.codesys4SourceApply', { interfaceId, path: value?.path ?? '' }, {
        origin: 'ui', viewer: viewer ?? undefined, signal: abort.signal, isCurrent: () => ticket === generation.current,
      });
      if (abort.signal.aborted || ticket !== generation.current) return;
      if (!result.ok) { setError(result.reason); return; }
      setStatus(result.value as Codesys4SourceStatus);
      await onApplied();
    } catch (err) {
      if (!abort.signal.aborted && ticket === generation.current) setError(err instanceof Error ? err.message : 'Could not apply the project source.');
    } finally {
      if (ticket === generation.current) { applyAbort.current = null; setBusy(false); }
    }
  };
  const pathChanged = status && (status.path ?? '') !== (value?.path ?? '');
  const applyView = useCommandView(projectMode ? {
    id: 'connect.codesys4SourceApply', args: () => ({ interfaceId, path: value?.path ?? '' }), viewer: viewer ?? undefined,
  } : null);
  return <Box sx={{ mb: 1 }}>
    <FormControl fullWidth size="small" sx={{ mb: 1 }}>
      <InputLabel id={labelId}>Source</InputLabel>
      <Select labelId={labelId} label="Source" value={projectMode ? 'project' : 'manual'} disabled={busy}
        onChange={e => onChange(e.target.value === 'project' ? { path: '' } : null)}>
        <MenuItem value="manual">Manual</MenuItem>
        <MenuItem value="project">CODESYS 4 project</MenuItem>
      </Select>
    </FormControl>
    {projectMode && <>
      <TextField fullWidth size="small" label="Project folder" value={value.path} disabled={busy}
        helperText="The project folder on the CONNECT host. Apply updates the gateway immediately."
        onChange={e => onChange({ path: e.target.value })} sx={{ mb: 1 }} />
      <Typography role="status" variant="body2" sx={{ mb: 1 }}>
        {connectionReason ?? (status ? `${pathChanged ? 'changed' : status.status} · ${status.conflicts.length} conflicts${pathChanged ? ' · Path not applied' : ''}` : 'Checking project source...')}
      </Typography>
      {(error || statusError || status?.error) && <Alert severity="error" sx={{ mb: 1 }}>{error || statusError || status?.error}</Alert>}
      {status?.conflicts.map((conflict, index) => <Typography key={`${conflict.name}-${index}`} variant="caption" display="block">
        {conflict.kind}: {conflict.name}
      </Typography>)}
      <Tooltip title={applyView.reason ?? ''}><span>
        <Button size="small" variant="outlined" {...applyView.dataAttrs} disabled={busy || applyView.disabled} onClick={() => { void apply(); }}>Apply</Button>
      </span></Tooltip>
    </>}
  </Box>;
}

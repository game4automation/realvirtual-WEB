// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, DialogTitle, DialogContent, DialogActions, Typography, Table, TableBody, TableCell, TableContainer, TableHead, TableRow } from '@mui/material';
import { RvDialog } from './RvDialog';
import { parseCodesysNvl } from '../import/codesys-nvl';
import { collectModelPlcSignals } from '../import/rv-plc-automap';
import { commandRegistry } from './rv-command-registry';
import { ensureConnectCommandsRegistered } from './connect-commands';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { holdConnectConfigEditing, type ConnectInterface, type NvlListConfig } from './connect-store';
import { InspectorRow } from './rv-inspector-row';
import { BooleanEditor, EnumEditor } from './rv-field-editors';
import type { ConnectInterfaceCreateResult } from './connect-file-sync';
import type { ConnectNvlImportArgs } from './connect-nvl-command';
import { DIVIDER, FS, INK_MID } from './shared-sx';

export default function NvlImportDialog({ targetInterfaceId, interfaces, onClose }: {
  targetInterfaceId: string | null; interfaces: ConnectInterface[]; onClose: () => void;
}) {
  const viewer = useOptionalViewer();
  const baseAtOpen = useRef(getOpenDocumentBase());
  const versions = useRef({ gvl: 0, types: 0 });
  const [xml, setXml] = useState('');
  const [types, setTypes] = useState('');
  const [fileName, setFileName] = useState('GVL');
  const [direction, setDirection] = useState<NvlListConfig['direction']>('Receive');
  const [target, setTarget] = useState(targetInterfaceId);
  const [allowWrites, setAllowWrites] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [reading, setReading] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState<Partial<ConnectNvlImportArgs>>({});
  const [decision, setDecision] = useState<Extract<ConnectInterfaceCreateResult, { decision: string }> | null>(null);
  useEffect(() => {
    const release = holdConnectConfigEditing();
    return () => { versions.current.gvl++; versions.current.types++; release(); };
  }, []);

  let preview: ReturnType<typeof parseCodesysNvl> | undefined;
  let problem = '';
  if (xml) try {
    preview = parseCodesysNvl(xml, types, direction);
    preview.list.name = fileName;
  } catch (e) { problem = String(e); }
  const modelTypes = new Map<string, string>();
  if (viewer) {
    const model = collectModelPlcSignals(viewer);
    for (const s of model) if (s.localName) modelTypes.set(s.localName, s.type);
    for (const s of model) modelTypes.set(s.name, s.type);
  }
  const conflicts = preview?.signals.filter(s => modelTypes.has(s.name) && modelTypes.get(s.name) !== s.type) ?? [];
  const resetDecisions = () => {
    setConfirmed(false);
    setDecision(null);
    setChoice({});
    setError('');
  };
  const read = async (file: File | undefined, kind: 'gvl' | 'types') => {
    const version = ++versions.current[kind];
    resetDecisions();
    if (kind === 'gvl') setXml('');
    else setTypes('');
    if (!file) return;
    setReading(n => n + 1);
    try {
      const text = await file.text();
      if (versions.current[kind] !== version) return;
      if (kind === 'gvl') { setXml(text); setFileName(file.name.replace(/\.gvl$/i, '')); }
      else setTypes(text);
    } catch (e) {
      if (versions.current[kind] === version) setError(String(e));
    } finally { setReading(n => n - 1); }
  };
  const canSubmit = !!preview && !busy && reading === 0 && (target === null || confirmed);
  const submit = async (answer: Partial<ConnectNvlImportArgs> = {}) => {
    if (!canSubmit || !preview) return;
    setBusy(true); setError('');
    try {
      ensureConnectCommandsRegistered();
      const base = getOpenDocumentBase();
      const initial = baseAtOpen.current;
      const same = base === initial || (base?.kind === 'document' && initial?.kind === 'document' && base.documentId === initial.documentId && base.path === initial.path);
      if (!same) throw new Error('The open CONNECT document changed.');
      const args = {
        ...choice, ...answer, targetInterfaceId: target, direction, list: preview.list,
        signals: preview.signals, allowWebToPlc: allowWrites,
        document: base?.kind === 'document' ? base.documentId ?? base.path : undefined
      };
      setChoice({ ...choice, ...answer });
      const result = await commandRegistry.execute<ConnectInterfaceCreateResult | { imported: true; conflicts: string[] }>(
        'connect.nvlImport', args, { origin: 'ui', ...(viewer ? { viewer } : {}) });
      if (!result.ok) throw new Error(result.reason);
      if ('decision' in result.value) setDecision(result.value);
      else if ('imported' in result.value && result.value.conflicts.length) {
        resetDecisions();
        setError(`Imported with conflicts: ${result.value.conflicts.join('; ')}`);
      } else onClose();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <RvDialog open onClose={onClose} forcedReason={busy ? 'running-operation' : undefined} fullWidth>
    <DialogTitle>Import CODESYS NVL</DialogTitle>
    <DialogContent>
      <InspectorRow label="GVL file"><input disabled={busy} aria-label="GVL file" type="file" accept=".gvl,.xml" onChange={e => void read(e.target.files?.[0], 'gvl')} /></InspectorRow>
      <InspectorRow label="TYPE declarations"><input disabled={busy} aria-label="TYPE declarations" type="file" accept=".xml,.export,.txt,.dut" onChange={e => void read(e.target.files?.[0], 'types')} /></InspectorRow>
      <InspectorRow label="Direction"><EnumEditor disabled={busy} ariaLabel="Direction" value={direction} options={['Receive', 'Send']} onChange={v => { setDirection(v as NvlListConfig['direction']); resetDecisions(); }} /></InspectorRow>
      <Typography sx={{ fontSize: FS.micro, color: INK_MID, mb: 1 }}>Receive: PLC sender. Send: PLC receiver.</Typography>
      <InspectorRow label="Target"><EnumEditor disabled={busy} ariaLabel="Target" value={target ?? 'New interface'} options={['New interface', ...interfaces.filter(i => i.type === 'Udp' && i.udp?.framing === 'CodesysNvl').map(i => i.id)]} onChange={v => { setTarget(v === 'New interface' ? null : v); resetDecisions(); }} /></InspectorRow>
      {preview && <>
        <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '4px 16px', my: 1.5, fontSize: FS.label, '& dt': { color: INK_MID }, '& dd': { m: 0, overflowWrap: 'anywhere' } }}>
          {[
            ['List', preview.list.name], ['ID', preview.list.listId],
            ['Direction', direction === 'Receive' ? 'Receive (PLC sends)' : 'Send (PLC receives)'],
            ['Pack', preview.list.pack ? 'Yes' : 'No'], ['Size', `${preview.list.totalBytes} bytes`],
            ['Telegrams', preview.telegramCount], ['Signals', preview.signals.length],
          ].map(([label, value]) => <Box key={label} sx={{ display: 'contents' }}><dt>{label}</dt><dd>{value}</dd></Box>)}
        </Box>
        {preview.notices.map(n => <Alert severity="info" key={n} sx={{ my: 1 }}>{n}</Alert>)}
        <TableContainer sx={{ maxHeight: 240, my: 1 }}>
          <Table size="small" stickyHeader aria-label="NVL signals" sx={{ '& th, & td': { borderColor: DIVIDER, px: 1, py: 0.5, fontSize: FS.label, overflowWrap: 'anywhere' }, tableLayout: 'fixed' }}>
            <TableHead><TableRow><TableCell>Name</TableCell><TableCell>Type</TableCell><TableCell>Offset</TableCell></TableRow></TableHead>
            <TableBody>{preview.signals.map(s => <TableRow key={s.name}><TableCell>{s.name}</TableCell><TableCell>{s.dataType}</TableCell><TableCell>{s.protocolAddress.split('/')[1]?.split(':')[0]}</TableCell></TableRow>)}</TableBody>
          </Table>
        </TableContainer>
      </>}
      {conflicts.map(s => <Alert severity="warning" key={s.name} sx={{ my: 1 }}>Conflict: {s.name}: model {modelTypes.get(s.name)}, imported {s.type}. Model type will be preserved.</Alert>)}
      {target === null && <InspectorRow label="Allow writing to PLC"><BooleanEditor disabled={busy} value={allowWrites} onChange={setAllowWrites} ariaLabel="Allow writing to PLC" /></InspectorRow>}
      {target !== null && <InspectorRow label="Confirm replacement"><BooleanEditor disabled={busy || reading > 0} value={confirmed} onChange={setConfirmed} ariaLabel="Confirm replacement" /></InspectorRow>}
      {(problem || error) && <Alert severity="error" sx={{ my: 1 }}>{problem || error}</Alert>}
      {decision && <Alert severity="info" sx={{ my: 1 }}>{decision.decision === 'destination-required' ? `Choose where to keep ${decision.suggestedFile}` : 'Replace the other document gateway configuration?'}</Alert>}
    </DialogContent>
    <DialogActions>
      <Button disabled={busy} onClick={onClose}>Cancel</Button>
      {decision ? decision.decision === 'destination-required' ? <>
        <Button disabled={!canSubmit || decision.readOnly} onClick={() => void submit({ destination: 'project' })}>Save in project</Button>
        <Button disabled={!canSubmit} onClick={() => void submit({ destination: 'gateway' })}>Keep on CONNECT</Button>
      </> : <Button disabled={!canSubmit} onClick={() => void submit({ replaceGatewayConfig: true })}>Replace</Button>
        : <Button disabled={!canSubmit} onClick={() => void submit()}>Import</Button>}
    </DialogActions>
  </RvDialog>;
}

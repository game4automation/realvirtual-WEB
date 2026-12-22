// SPDX-License-Identifier: AGPL-3.0-only
import { Alert, Box, Button, DialogTitle, DialogContent, DialogActions, Typography, Table, TableBody, TableCell, TableContainer, TableHead, TableRow } from '@mui/material';
import { RvDialog } from './RvDialog';
import { InspectorRow } from './rv-inspector-row';
import { BooleanEditor, EnumEditor, NumberEditor, StringEditor } from './rv-field-editors';
import { DIVIDER, FS, INK_MID } from './shared-sx';
import { useNvlExport } from './connect-nvl-export-controller';
import { isNvlLoopback } from './connect-nvl-export-state';
import { parseCommentAddress } from '../import/rv-plc-automap';

export default function NvlExportDialog({ targetInterfaceId, onClose }: { targetInterfaceId: string; onClose: () => void }) {
  const state = useNvlExport(targetInterfaceId, onClose);
  const { target, options, preview, busy, frozen, decision, rejected, exclude } = state;
  const disabled = busy || frozen;
  const update = (patch: Partial<typeof options>) => state.setOptions(previous => ({ ...previous, ...patch }));
  const emptyAddress = !options.senderAddress?.trim();
  const toggle = (name: string, selected: boolean) => state.setExclude(previous => selected ? previous.filter(n => n !== name) : [...new Set([...previous, name])]);
  return <RvDialog open onClose={onClose} forcedReason={busy ? 'running-operation' : undefined} fullWidth maxWidth="md">
    <DialogTitle>Export CODESYS network variable lists</DialogTitle>
    <DialogContent>
      <InspectorRow label="Float type"><EnumEditor disabled={disabled} ariaLabel="Float type" value={options.floatType ?? 'REAL'} options={['REAL', 'LREAL']} onChange={value => update({ floatType: value as 'REAL' | 'LREAL' })} /></InspectorRow>
      <InspectorRow label="Interval"><NumberEditor disabled={disabled} ariaLabel="Interval" value={options.intervalMs ?? preview?.files[0]?.list.intervalMs ?? 50} min={1} max={2147483647} integer unit="ms" onChange={intervalMs => update({ intervalMs })} /></InspectorRow>
      <InspectorRow label="Min. gap"><Typography sx={{ fontSize: FS.label }}>{preview?.files[0]?.list.minGapMs ?? 20} ms</Typography></InspectorRow>
      {(['Receive', 'Send'] as const).map(direction => {
        const sender = direction === 'Receive';
        const file = preview?.files.find(f => f.direction === direction);
        const rows = state.model.filter(s => s.type.startsWith(sender ? 'PLCOutput' : 'PLCInput'));
        const idKey = sender ? 'listIdPlcToTwin' : 'listIdTwinToPlc';
        const saved = target?.udp?.nvlLists?.filter(l => l.direction === direction) ?? [];
        const listId = options[idKey] ?? file?.list.listId ?? (saved.length === 1 ? saved[0].listId : sender ? 1 : 2);
        return <Box key={direction} sx={{ my: 1.5 }}>
          <Typography sx={{ fontSize: FS.body, fontWeight: 600 }}>{sender ? 'PLC → twin (Sender in CODESYS)' : 'Twin → PLC (Receiver in CODESYS)'}</Typography>
          <InspectorRow label={sender ? 'Sender list ID' : 'Receiver list ID'}><NumberEditor disabled={disabled} ariaLabel={sender ? 'Sender list ID' : 'Receiver list ID'} value={listId} min={0} max={65535} integer onChange={value => update({ [idKey]: value })} /></InspectorRow>
          {sender && <InspectorRow label="Sender target address"><StringEditor disabled={disabled} ariaLabel="Sender target address" value={options.senderAddress ?? ''} onChange={senderAddress => update({ senderAddress })} /></InspectorRow>}
          <Typography sx={{ fontSize: FS.label, color: INK_MID }}>Port {sender ? target?.udp?.localPort : target?.udp?.remotePort}</Typography>
          <Button size="small" disabled={disabled} onClick={() => state.setExclude(previous => previous.filter(n => !rows.some(s => s.name === n)))}>All {sender ? 'outputs' : 'inputs'}</Button>
          <Button size="small" disabled={disabled} onClick={() => state.setExclude(previous => [...new Set([...previous, ...rows.map(s => s.name)])])}>No {sender ? 'outputs' : 'inputs'}</Button>
          <TableContainer sx={{ maxHeight: 240, my: 1 }}>
            <Table size="small" stickyHeader aria-label={sender ? 'PLC outputs' : 'PLC inputs'} sx={{ '& th, & td': { borderColor: DIVIDER, px: 1, py: 0.5, fontSize: FS.label, overflowWrap: 'anywhere' }, tableLayout: 'fixed' }}>
              <TableHead><TableRow>{['Include', 'Name', 'Type', 'Offset', 'Comment / reason'].map(label => <TableCell key={label}>{label}</TableCell>)}</TableRow></TableHead>
              <TableBody>{rows.map(s => {
                const signal = file?.signals.find(v => v.name === s.name);
                const reason = rejected.get(s.name);
                return <TableRow key={s.name}>
                  <TableCell><BooleanEditor disabled={disabled || !!reason} ariaLabel={`Include ${s.name}`} value={!exclude.includes(s.name) && !reason} onChange={selected => toggle(s.name, selected)} /></TableCell>
                  <TableCell>{s.name}</TableCell><TableCell>{signal?.dataType ?? s.type}</TableCell><TableCell>{signal?.protocolAddress.split('/')[1]?.split(':')[0] ?? '—'}</TableCell>
                  <TableCell>{reason ?? (parseCommentAddress(s.comment)?.text ?? s.comment)}</TableCell>
                </TableRow>;
              })}</TableBody>
            </Table>
          </TableContainer>
          {file && <Typography sx={{ fontSize: FS.label }}>{file.signals.length} variables, {file.list.totalBytes} bytes, {file.telegramCount} {file.telegramCount === 1 ? 'telegram' : 'telegrams'}</Typography>}
          {!file && !state.loading && !state.problem && <Typography sx={{ fontSize: FS.label }}>No variables selected.</Typography>}
        </Box>;
      })}
      {[...rejected].map(([name, reason]) => <Alert severity="warning" key={name} sx={{ my: 1 }}>{name}: {reason}</Alert>)}
      {preview?.notices.map((notice, index) => <Alert severity="info" key={index} sx={{ my: 1 }}>{notice}</Alert>)}
      {isNvlLoopback(target?.udp?.remoteHost ?? '') && target?.udp?.localPort === target?.udp?.remotePort && <Alert severity="warning" sx={{ my: 1 }}>CONNECT and the PLC use the same port on this PC. Use e.g. 1203 / 1202.</Alert>}
      <Alert severity="info" sx={{ my: 1 }}>After linking the sender file in CODESYS, check its list identifier, port and target address in the list properties.</Alert>
      <InspectorRow label="Also create these lists in the interface"><BooleanEditor disabled={disabled || !state.capable} ariaLabel="Also create these lists in the interface" value={state.apply && state.capable} onChange={state.setApply} /></InspectorRow>
      {!state.capable && <Alert severity="info">CONNECT &gt;= 1.11 needed to create these lists.</Alert>}
      {emptyAddress && <Alert severity="error" sx={{ my: 1 }}>Enter the sender target address before exporting.</Alert>}
      {state.loading && !frozen && <Typography sx={{ fontSize: FS.micro, color: INK_MID }}>Loading export…</Typography>}
      {(state.problem || state.error) && <Alert severity="error" sx={{ my: 1, whiteSpace: 'pre-line' }}>{state.error || state.problem}</Alert>}
      {frozen && <Typography sx={{ fontSize: FS.label }}>{state.completed} of {preview?.files.length} lists created. Downloads and pending lists use the saved export content.</Typography>}
      {decision && <Alert severity="info" sx={{ my: 1 }}>{decision.decision === 'destination-required' ? `Choose where to keep ${decision.suggestedFile}` : 'Replace the other document gateway configuration?'}</Alert>}
    </DialogContent>
    <DialogActions>
      <Button disabled={busy} onClick={onClose}>Cancel</Button>
      {decision ? decision.decision === 'destination-required' ? <>
        <Button disabled={busy || decision.readOnly} onClick={() => void state.submit({ destination: 'project' })}>Save in project</Button>
        <Button disabled={busy} onClick={() => void state.submit({ destination: 'gateway' })}>Keep on CONNECT</Button>
      </> : <Button disabled={busy || decision.readOnly} onClick={() => void state.submit({ replaceGatewayConfig: true })}>Replace</Button>
        : <Button disabled={busy || (!frozen && (state.loading || !preview?.files.length || !!state.problem || emptyAddress))} onClick={() => void state.submit()}>{frozen ? 'Retry' : 'Export'}</Button>}
    </DialogActions>
  </RvDialog>;
}

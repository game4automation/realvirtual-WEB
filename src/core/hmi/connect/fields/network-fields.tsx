// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Suspense, lazy, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Typography, IconButton, Button, TextField, Checkbox, MenuItem, Select, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, FormControl, InputLabel, FormControlLabel } from '@mui/material';
import { Delete } from '@mui/icons-material';
import { AddActionButton } from '../../rv-add-action-button';
import { DIVIDER, FS, INK_MID } from '../../shared-sx';
import { ROS_TOPIC_DEFAULTS } from '../../connect-profiles';
import type { RosSettings, RosTopicConfig, RosServiceConfig, UdpSettings, WebSocketRealtimeSettings } from '../../connect-types';
import { splitList } from './field-controls';
import { InspectorRow } from '../../rv-inspector-row';
import { gatewaySupportsNvl, getConnectSnapshot, subscribeConnectStore } from '../../connect-state';
const NvlImportDialog = lazy(() => import('../../connect-nvl-import'));
const NvlExportDialog = lazy(() => import('../../connect-nvl-export'));
const NvlListsEditor = lazy(() => import('../../connect-nvl-lists-editor'));


/** ROS topic and service settings; signal bindings stay in the interface's normal signal list. */
export function RosFieldsBlock({ value, onChange }: {
  value: RosSettings;
  onChange: (patch: Partial<RosSettings>) => void;
}) {
  const patchTopic = (index: number, patch: Partial<RosTopicConfig>) => onChange({
    topics: value.topics.map((topic, i) => i === index ? { ...topic, ...patch } : topic),
  });
  const patchService = (index: number, patch: Partial<RosServiceConfig>) => onChange({
    services: value.services.map((service, i) => i === index ? { ...service, ...patch } : service),
  });
  const tableSx = {
    '& th, & td': { borderColor: DIVIDER, px: 0.75, py: 1, verticalAlign: 'top' },
    '& th': { fontSize: FS.label, color: INK_MID },
  };
  return (
    <>
      <TextField
        fullWidth size="small" label="URL" value={value.url}
        onChange={e => onChange({ url: e.target.value })} sx={{ mb: 1 }}
      />
      <TextField
        fullWidth size="small" label="Token" type="password" value={value.token ?? ''}
        onChange={e => onChange({ token: e.target.value })}
        placeholder="Unchanged" helperText="Leave untouched to keep the stored token. Enter a value and clear it to delete it." sx={{ mb: 1 }}
      />
      <TextField
        fullWidth size="small" label="Axis count" value={value.axisCount}
        onChange={e => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })} sx={{ mb: 1 }}
      />
      <Typography sx={{ fontSize: FS.micro, color: INK_MID, mb: 1 }}>
        Signal address: {'<topic>#<field path>'}, e.g. /cmd_vel#linear.x.
        At most one JointState and one Pose topic per interface.
        Si converts m → mm and rad → deg. Use Raw for linear JointState axes.
      </Typography>
      <Typography sx={{ fontSize: FS.body, fontWeight: 600 }}>Topics</Typography>
      <TableContainer>
        <Table size="small" aria-label="Topics" sx={{ ...tableSx, minWidth: 740 }}>
          <TableHead>
            <TableRow>
              <TableCell>Topic / message type</TableCell>
              <TableCell>Mode / units</TableCell>
              <TableCell>Timing / queue</TableCell>
              <TableCell>Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {value.topics.map((topic, index) => (
              <TableRow key={index}>
                <TableCell>
                  <TextField fullWidth size="small" label="Topic" value={topic.topic}
                    onChange={e => patchTopic(index, { topic: e.target.value })} sx={{ mb: 1 }} />
                  <TextField fullWidth size="small" label="Message type" value={topic.messageType}
                    onChange={e => patchTopic(index, { messageType: e.target.value })} />
                  {topic.mode === 'JointState' && (
                    <RosJointNamesField value={topic.jointNames}
                      onChange={jointNames => patchTopic(index, { jointNames })} />
                  )}
                </TableCell>
                <TableCell>
                  <FormControl fullWidth size="small" sx={{ mb: 1 }}>
                    <InputLabel id={`ros-mode-${index}`}>Mode</InputLabel>
                    <Select labelId={`ros-mode-${index}`} label="Mode" value={topic.mode}
                      onChange={e => patchTopic(index, { mode: e.target.value as RosTopicConfig['mode'] })}>
                      {(['Fields', 'JointState', 'Pose', 'Twist'] as const).map(mode => (
                        <MenuItem key={mode} value={mode}>{mode}</MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                  <FormControl fullWidth size="small">
                    <InputLabel id={`ros-units-${index}`}>Unit mode</InputLabel>
                    <Select labelId={`ros-units-${index}`} label="Unit mode" value={topic.unitMode}
                      onChange={e => patchTopic(index, { unitMode: e.target.value as RosTopicConfig['unitMode'] })}>
                      <MenuItem value="Si">Si</MenuItem>
                      <MenuItem value="Raw">Raw</MenuItem>
                    </Select>
                  </FormControl>
                </TableCell>
                <TableCell>
                  <TextField fullWidth size="small" label="Throttle (ms)" value={topic.throttleRateMs}
                    onChange={e => patchTopic(index, { throttleRateMs: parseInt(e.target.value, 10) || 0 })} sx={{ mb: 1 }} />
                  <TextField fullWidth size="small" label="Queue length" value={topic.queueLength}
                    onChange={e => patchTopic(index, { queueLength: parseInt(e.target.value, 10) || 0 })} sx={{ mb: 1 }} />
                  <TextField fullWidth size="small" label="Publish interval (ms)" value={topic.publishIntervalMs}
                    onChange={e => patchTopic(index, { publishIntervalMs: parseInt(e.target.value, 10) || 0 })} />
                </TableCell>
                <TableCell>
                  <FormControlLabel sx={{ m: 0 }}
                    control={<Checkbox size="small" checked={topic.publishOnChange}
                      onChange={e => patchTopic(index, { publishOnChange: e.target.checked })} />}
                    label={<Typography sx={{ fontSize: FS.body }}>Publish on change</Typography>} />
                  <IconButton size="small" aria-label={`Delete topic ${index + 1}`}
                    onClick={() => onChange({ topics: value.topics.filter((_, i) => i !== index) })}>
                    <Delete fontSize="small" />
                  </IconButton>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      <Box sx={{ mb: 1 }}>
        <AddActionButton label="Add topic"
          onClick={() => onChange({ topics: [...value.topics, { ...ROS_TOPIC_DEFAULTS, jointNames: [] }] })} />
      </Box>
      <Typography sx={{ fontSize: FS.body, fontWeight: 600 }}>Services</Typography>
      <TableContainer>
        <Table size="small" aria-label="Services" sx={tableSx}>
          <TableHead>
            <TableRow><TableCell>Service</TableCell><TableCell>Service type</TableCell><TableCell>Actions</TableCell></TableRow>
          </TableHead>
          <TableBody>
            {value.services.map((service, index) => (
              <TableRow key={index}>
                <TableCell>
                  <TextField fullWidth size="small" label="Service" value={service.service}
                    onChange={e => patchService(index, { service: e.target.value })} />
                </TableCell>
                <TableCell>
                  <TextField fullWidth size="small" label="Service type" value={service.serviceType}
                    onChange={e => patchService(index, { serviceType: e.target.value })} />
                </TableCell>
                <TableCell>
                  <IconButton size="small" aria-label={`Delete service ${index + 1}`}
                    onClick={() => onChange({ services: value.services.filter((_, i) => i !== index) })}>
                    <Delete fontSize="small" />
                  </IconButton>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      <AddActionButton label="Add service"
        onClick={() => onChange({ services: [...value.services, { service: '', serviceType: '' }] })} />
    </>
  );
}

/** Keep the text draft so typing a comma does not discard the separator before the next name. */
function RosJointNamesField({ value, onChange }: { value: string[]; onChange: (names: string[]) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <TextField fullWidth size="small" label="Joint names (comma-separated)" value={draft ?? value.join(', ')}
      onChange={e => { setDraft(e.target.value); onChange(splitList(e.target.value)); }}
      onBlur={() => setDraft(null)} sx={{ mt: 1 }} />
  );
}

/** UDP telegram fields (nested `udp` settings block, plan-540 Phase 6). */
export function UdpFieldsBlock({
  value,
  onChange,
  interfaceId = null,
}: {
  interfaceId?: string | null;
  value: UdpSettings;
  onChange: (patch: Partial<UdpSettings>) => void;
}) {
  const snapshot = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const capable = gatewaySupportsNvl(snapshot);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const importSettingsBefore = useRef<UdpSettings | undefined>(undefined);
  const exportSettingsBefore = useRef<UdpSettings | undefined>(undefined);
  const savedUdp = snapshot.interfaces.find(i => i.id === interfaceId)?.udp;
  const exportNeedsSave = !savedUdp || JSON.stringify(savedUdp) !== JSON.stringify(value);
  return (
    <>
      <InspectorRow label="Framing"><Select size="small" inputProps={{ 'aria-label': 'Framing' }} disabled={!capable} value={capable ? value.framing ?? 'Raw' : 'Raw'} onChange={e => onChange({ framing: e.target.value as UdpSettings['framing'] })}><MenuItem value="Raw">Raw</MenuItem>{capable && <MenuItem value="CodesysNvl">CODESYS NVL</MenuItem>}</Select></InspectorRow>
      {!capable && <Typography sx={{ fontSize: FS.micro, color: INK_MID }}>CONNECT &gt;= 1.11 needed for CODESYS NVL</Typography>}
      {capable && value.framing === 'CodesysNvl' && <>
        <InspectorRow label="String encoding"><Select size="small" inputProps={{ 'aria-label': 'String encoding' }} value={value.nvlStringEncoding ?? 'Utf8'} onChange={e => onChange({ nvlStringEncoding: e.target.value as UdpSettings['nvlStringEncoding'] })}><MenuItem value="Utf8">UTF-8</MenuItem><MenuItem value="Latin1">Latin-1</MenuItem></Select></InspectorRow>
        <Suspense fallback={<Typography sx={{ fontSize: FS.micro, color: INK_MID }}>Loading lists…</Typography>}><NvlListsEditor value={value} onChange={onChange} /></Suspense>
      </>}
      <Button size="small" variant="outlined" sx={{ my: 1 }} disabled={!capable} onClick={() => {
        importSettingsBefore.current = getConnectSnapshot().interfaces.find(i => i.id === interfaceId)?.udp;
        setImportOpen(true);
      }}>Import .gvl…</Button>
      {capable && value.framing === 'CodesysNvl' && <>
        <Button size="small" variant="outlined" sx={{ my: 1, ml: 1 }} disabled={exportNeedsSave} onClick={() => {
          exportSettingsBefore.current = savedUdp;
          setExportOpen(true);
        }}>Export .gvl…</Button>
        {exportNeedsSave && <Typography sx={{ fontSize: FS.micro, color: INK_MID }}>Save the interface first</Typography>}
      </>}
      {exportOpen && interfaceId && <Suspense fallback={<Typography sx={{ fontSize: FS.micro, color: INK_MID }}>Loading export…</Typography>}><NvlExportDialog targetInterfaceId={interfaceId} onClose={() => {
        setExportOpen(false);
        const imported = getConnectSnapshot().interfaces.find(i => i.id === interfaceId)?.udp;
        if (imported && imported !== exportSettingsBefore.current) onChange(imported);
      }} /></Suspense>}
      {importOpen && <Suspense fallback={<Typography sx={{ fontSize: FS.micro, color: INK_MID }}>Loading import…</Typography>}><NvlImportDialog targetInterfaceId={snapshot.interfaces.some(i => i.id === interfaceId && i.udp?.framing === 'CodesysNvl') ? interfaceId : null} interfaces={snapshot.interfaces} onClose={() => {
        setImportOpen(false);
        const imported = getConnectSnapshot().interfaces.find(i => i.id === interfaceId)?.udp;
        if (imported && imported !== importSettingsBefore.current) onChange(imported);
      }} /></Suspense>}

      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Remote host" value={value.remoteHost}
          onChange={(e) => onChange({ remoteHost: e.target.value })}
          placeholder="127.0.0.1" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Remote port" value={value.remotePort}
          onChange={(e) => onChange({ remotePort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Local bind address" value={value.localBindAddress}
          onChange={(e) => onChange({ localBindAddress: e.target.value })}
          placeholder="0.0.0.0" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Local port" value={value.localPort}
          onChange={(e) => onChange({ localPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.littleEndian} onChange={(e) => onChange({ littleEndian: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Little-endian INT and REAL (off = big-endian, Siemens)</Typography>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Symbol table CSV (path on the CONNECT machine)" value={value.symbolTable}
          onChange={(e) => onChange({ symbolTable: e.target.value })}
          sx={{ flex: 3 }}
        />
        <TextField
          size="small" label="Separator" value={value.splitChar}
          onChange={(e) => onChange({ splitChar: e.target.value })}
          placeholder=";" sx={{ flex: 1 }}
        />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses are &lt;offset&gt;:&lt;BOOL|INT|REAL&gt; in the send or receive telegram (0:BOOL, 4:INT, 8:REAL).
      </Typography>
    </>
  );
}

/** WebSocket Realtime (realvirtual protocol v2) fields (nested `webSocketRealtime` settings block, plan-540 Phase 7). */
export function WebSocketRealtimeFieldsBlock({
  value,
  onChange,
}: {
  value: WebSocketRealtimeSettings;
  onChange: (patch: Partial<WebSocketRealtimeSettings>) => void;
}) {
  return (
    <>
      <FormControl fullWidth size="small" sx={{ mb: 1 }}>
        <InputLabel id="wsrt-mode-label">Mode</InputLabel>
        <Select
          labelId="wsrt-mode-label" label="Mode"
          value={value.isServer ? 'server' : 'client'}
          onChange={(e) => onChange({ isServer: e.target.value === 'server' })}
        >
          <MenuItem value="server">Server (peers connect to CONNECT)</MenuItem>
          <MenuItem value="client">Client (CONNECT connects to a server)</MenuItem>
        </Select>
      </FormControl>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        {value.isServer ? (
          <TextField
            size="small" label="Bind address" value={value.bindAddress}
            onChange={(e) => onChange({ bindAddress: e.target.value })}
            placeholder="127.0.0.1" sx={{ flex: 2 }}
          />
        ) : (
          <TextField
            size="small" label="Server address" value={value.address}
            onChange={(e) => onChange({ address: e.target.value })}
            placeholder="127.0.0.1" sx={{ flex: 2 }}
          />
        )}
        <TextField
          size="small" label="Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Path" value={value.path}
          onChange={(e) => onChange({ path: e.target.value })}
          placeholder="/" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="API key" type="password" value={value.apiKey ?? ''}
          onChange={(e) => onChange({ apiKey: e.target.value || null })}
          sx={{ flex: 1 }}
        />
      </Box>
      {value.isServer ? (
        <>
          <TextField
            fullWidth size="small" label="Allowed browser origins (comma-sep.)"
            value={value.allowedOrigins.join(', ')}
            onChange={(e) => onChange({ allowedOrigins: splitList(e.target.value) })}
            placeholder="https://hmi.example.com" sx={{ mb: 0.5 }}
          />
          <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
            127.0.0.1 accepts peers on this machine only. Any other bind address requires an API key.
          </Typography>
        </>
      ) : (
        <>
          <TextField
            fullWidth size="small" label="Client name" value={value.clientName}
            onChange={(e) => onChange({ clientName: e.target.value })}
            sx={{ mb: 1 }}
          />
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
            <Checkbox size="small" checked={value.useSsl} onChange={(e) => onChange({ useSsl: e.target.checked })} />
            <Typography sx={{ fontSize: 12 }}>Use SSL (wss://)</Typography>
          </Box>
        </>
      )}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.onlyTransmitChangedInputs} onChange={(e) => onChange({ onlyTransmitChangedInputs: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Send changed inputs only</Typography>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Max message (bytes)" value={value.maxMessageBytes}
          onChange={(e) => onChange({ maxMessageBytes: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="wsrt-dir-label">Import default direction</InputLabel>
          <Select
            labelId="wsrt-dir-label" label="Import default direction"
            value={value.defaultSignalDirection === 'Input' ? 'Input' : 'Output'}
            onChange={(e) => onChange({ defaultSignalDirection: e.target.value })}
          >
            <MenuItem value="Output">Output</MenuItem>
            <MenuItem value="Input">Input</MenuItem>
          </Select>
        </FormControl>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.usePatternMatching} onChange={(e) => onChange({ usePatternMatching: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Infer direction from signal names (import)</Typography>
      </Box>
      {value.usePatternMatching && (
        <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
          <TextField
            size="small" label="Input patterns"
            value={value.inputPatterns.join(', ')}
            onChange={(e) => onChange({ inputPatterns: splitList(e.target.value) })}
            placeholder="Unity" sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Output patterns"
            value={value.outputPatterns.join(', ')}
            onChange={(e) => onChange({ outputPatterns: splitList(e.target.value) })}
            sx={{ flex: 1 }}
          />
        </Box>
      )}
    </>
  );
}

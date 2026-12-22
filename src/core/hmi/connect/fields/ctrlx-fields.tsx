// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Box, Typography, Button, TextField, Divider, Checkbox, Collapse, MenuItem, Select, FormControl, InputLabel, FormControlLabel } from '@mui/material';
import { ExpandMore, ExpandLess } from '@mui/icons-material';
import type { CtrlXSettings, CtrlXDataLayerSettings, KebaSettings } from '../../connect-types';
import { DecimalTextField } from './field-controls';


/** ctrlX-specific fields (nested `ctrlX` settings block). */
export function CtrlXFieldsBlock({
  value,
  onChange,
}: {
  value: CtrlXSettings;
  onChange: (patch: Partial<CtrlXSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Address" value={value.address}
        onChange={(e) => onChange({ address: e.target.value })}
        placeholder="192.168.1.30" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
        <Checkbox size="small" checked={value.useSsl} onChange={(e) => onChange({ useSsl: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Use SSL (reverse proxy + auth)</Typography>
      </Box>
      {value.useSsl ? (
        <>
          <TextField
            fullWidth size="small" label="Bridge Path" value={value.bridgePath}
            onChange={(e) => onChange({ bridgePath: e.target.value })}
            sx={{ mb: 1 }}
          />
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <TextField
              size="small" label="Username" value={value.username ?? ''}
              onChange={(e) => onChange({ username: e.target.value || null })}
              sx={{ flex: 1 }}
            />
            <TextField
              size="small" label="Password" type="password" value={value.password ?? ''}
              onChange={(e) => onChange({ password: e.target.value || null })}
              sx={{ flex: 1 }}
            />
          </Box>
          <TextField
            fullWidth size="small" label="Token TTL fallback (minutes)"
            value={value.tokenTtlMinutes}
            onChange={(e) => onChange({ tokenTtlMinutes: parseInt(e.target.value, 10) || 0 })}
            sx={{ mb: 1 }}
          />
        </>
      ) : (
        <TextField
          fullWidth size="small" label="Direct Port" value={value.directPort}
          onChange={(e) => onChange({ directPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ mb: 1 }}
        />
      )}
      <TextField
        fullWidth size="small" label="Bridge publish interval (ms, empty = bridge setting)"
        value={value.publishIntervalMs ?? ''}
        onChange={(e) => {
          const text = e.target.value.trim();
          onChange({ publishIntervalMs: text === '' ? null : (parseInt(text, 10) || 0) });
        }}
        sx={{ mb: 1 }}
      />
    </>
  );
}

/** Native ctrlX Data Layer fields (nested `ctrlXDataLayer` settings block). */
export function CtrlXDataLayerFieldsBlock({
  value,
  onChange,
}: {
  value: CtrlXDataLayerSettings;
  onChange: (patch: Partial<CtrlXDataLayerSettings>) => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);

  return (
    <>
      <Typography sx={{ fontSize: 11, fontWeight: 600, color: 'text.secondary', mb: 1 }}>
        Connection
      </Typography>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Address" value={value.address}
          onChange={(e) => onChange({ address: e.target.value })}
          placeholder="192.168.1.32" sx={{ flex: 2, minWidth: 0 }}
        />
        <TextField
          size="small" label="Port" type="number" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1, minWidth: 0 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Username" value={value.username ?? ''}
          onChange={(e) => onChange({ username: e.target.value || null })}
          sx={{ flex: 1, minWidth: 0 }}
        />
        <TextField
          size="small" label="Password" type="password" value={value.password ?? ''}
          onChange={(e) => onChange({ password: e.target.value || null })}
          sx={{ flex: 1, minWidth: 0 }}
        />
      </Box>
      <FormControlLabel
        sx={{ m: 0, alignItems: 'center' }}
        control={(
          <Checkbox
            size="small"
            checked={value.allowUntrustedCertificate}
            onChange={(e) => onChange({ allowUntrustedCertificate: e.target.checked })}
          />
        )}
        label={<Typography sx={{ fontSize: 12 }}>Allow untrusted certificate</Typography>}
      />
      <Typography sx={{ fontSize: 10, color: 'text.secondary', ml: 4.5, mb: 1.5, lineHeight: 1.5 }}>
        A factory-default ctrlX uses a self-signed certificate; enable this to connect until a trusted certificate is installed.
      </Typography>

      <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)', mb: 1.25 }} />
      <Typography sx={{ fontSize: 11, fontWeight: 600, color: 'text.secondary', mb: 0.5 }}>
        Subscription
      </Typography>
      <FormControlLabel
        sx={{ m: 0, mb: 0.5 }}
        control={(
          <Checkbox
            size="small"
            checked={value.useStatelessSubscription}
            onChange={(e) => onChange({ useStatelessSubscription: e.target.checked })}
          />
        )}
        label={<Typography sx={{ fontSize: 12 }}>Use stateless subscription</Typography>}
      />
      <TextField
        fullWidth size="small" label="Publish Interval (ms)" type="number"
        value={value.publishIntervalMs}
        onChange={(e) => onChange({ publishIntervalMs: parseInt(e.target.value, 10) || 0 })}
        sx={{ mb: 0.5 }}
      />

      <Button
        size="small"
        color="inherit"
        endIcon={advancedOpen ? <ExpandLess /> : <ExpandMore />}
        aria-expanded={advancedOpen}
        aria-controls="ctrlx-datalayer-advanced-fields"
        onClick={() => setAdvancedOpen(open => !open)}
        sx={{ px: 0.5, mb: 0.5, color: 'text.secondary', fontSize: 11, textTransform: 'none' }}
      >
        Advanced
      </Button>
      <Collapse in={advancedOpen}>
        <Box id="ctrlx-datalayer-advanced-fields">
          {!value.useStatelessSubscription && (
            <>
              <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
                <TextField
                  size="small" label="Keepalive Interval (ms)" type="number"
                  value={value.keepaliveIntervalMs}
                  onChange={(e) => onChange({ keepaliveIntervalMs: parseInt(e.target.value, 10) || 0 })}
                  sx={{ flex: 1, minWidth: 0 }}
                />
                <TextField
                  size="small" label="Error Interval (ms)" type="number"
                  value={value.errorIntervalMs}
                  onChange={(e) => onChange({ errorIntervalMs: parseInt(e.target.value, 10) || 0 })}
                  sx={{ flex: 1, minWidth: 0 }}
                />
              </Box>
              <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
                <TextField
                  size="small" label="Sampling Interval (µs)" type="number"
                  value={value.samplingIntervalUs}
                  onChange={(e) => onChange({ samplingIntervalUs: parseInt(e.target.value, 10) || 0 })}
                  sx={{ flex: 1, minWidth: 0 }}
                />
                <TextField
                  size="small" label="Queue Size" type="number"
                  value={value.queueSize}
                  onChange={(e) => onChange({ queueSize: parseInt(e.target.value, 10) || 0 })}
                  sx={{ flex: 1, minWidth: 0 }}
                />
              </Box>
              <Box sx={{ display: 'flex', gap: 1, mb: 1.5 }}>
                <FormControl size="small" sx={{ flex: 1, minWidth: 0 }}>
                  <InputLabel id="ctrlx-datalayer-queue-behaviour-label">Queue Behaviour</InputLabel>
                  <Select
                    labelId="ctrlx-datalayer-queue-behaviour-label"
                    label="Queue Behaviour"
                    value={value.queueBehaviour}
                    onChange={(e) => onChange({
                      queueBehaviour: e.target.value as CtrlXDataLayerSettings['queueBehaviour'],
                    })}
                  >
                    <MenuItem value="DiscardOldest">DiscardOldest</MenuItem>
                    <MenuItem value="DiscardNewest">DiscardNewest</MenuItem>
                  </Select>
                </FormControl>
                <FormControl size="small" sx={{ flex: 1, minWidth: 0 }}>
                  <InputLabel id="ctrlx-datalayer-value-change-label">Value Change</InputLabel>
                  <Select
                    labelId="ctrlx-datalayer-value-change-label"
                    label="Value Change"
                    value={value.valueChange}
                    onChange={(e) => onChange({
                      valueChange: e.target.value as CtrlXDataLayerSettings['valueChange'],
                    })}
                  >
                    <MenuItem value="Status">Status</MenuItem>
                    <MenuItem value="StatusValue">StatusValue</MenuItem>
                    <MenuItem value="StatusValueTimestamp">StatusValueTimestamp</MenuItem>
                  </Select>
                </FormControl>
              </Box>
            </>
          )}

          <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)', mb: 1.25 }} />
          <Typography sx={{ fontSize: 11, fontWeight: 600, color: 'text.secondary', mb: 1 }}>
            Discovery
          </Typography>
          <TextField
            fullWidth size="small" label="Browse Root Paths"
            value={value.browseRootPaths.join(', ')}
            onChange={(e) => onChange({ browseRootPaths: e.target.value.split(',').map(path => path.trim()) })}
            onBlur={() => onChange({ browseRootPaths: value.browseRootPaths.filter(Boolean) })}
            placeholder="plc/app/Application/sym"
            sx={{ mb: 0.25 }}
          />
          <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
            Comma-separated browse roots. Leave empty to use configured signal parents and the Data Layer root.
          </Typography>
          <TextField
            fullWidth size="small" label="Max Subscription Nodes" type="number"
            value={value.maxSubscriptionNodes}
            onChange={(e) => onChange({ maxSubscriptionNodes: parseInt(e.target.value, 10) || 0 })}
            sx={{ mb: 1 }}
          />
        </Box>
      </Collapse>
    </>
  );
}

/** Keba-specific fields (nested `keba` settings block). */
export function KebaFieldsBlock({
  value,
  onChange,
}: {
  value: KebaSettings;
  onChange: (patch: Partial<KebaSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Host" value={value.host}
        onChange={(e) => onChange({ host: e.target.value })}
        placeholder="192.168.1.100" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="HTTP Port" value={value.httpPort}
          onChange={(e) => onChange({ httpPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="WebSocket Port" value={value.wsPort}
          onChange={(e) => onChange({ wsPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Username" value={value.username ?? ''}
          onChange={(e) => onChange({ username: e.target.value || null })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Password" type="password" value={value.password ?? ''}
          onChange={(e) => onChange({ password: e.target.value || null })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Cycle Time (ms)" value={value.cycleTimeMs}
          onChange={(e) => onChange({ cycleTimeMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Browse roots (comma-sep.)"
          value={value.importRootPaths.join(', ')}
          onChange={(e) => onChange({ importRootPaths: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })}
          placeholder="SYS, PLC" sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Input topic" value={value.inputTopicName}
          onChange={(e) => onChange({ inputTopicName: e.target.value })}
          placeholder="realvirtual_inputs" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Output topic" value={value.outputTopicName}
          onChange={(e) => onChange({ outputTopicName: e.target.value })}
          placeholder="realvirtual_outputs" sx={{ flex: 1 }}
        />
      </Box>
      <DecimalTextField
        label="Connection timeout (s)" value={value.connectionTimeoutSeconds}
        onCommit={(connectionTimeoutSeconds) => onChange({ connectionTimeoutSeconds })}
        sx={{ mb: 1, width: '100%' }}
      />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.useOnChange} onChange={(e) => onChange({ useOnChange: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Subscribe on-change (instead of periodic)</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.usePatternMatching} onChange={(e) => onChange({ usePatternMatching: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Infer direction from variable names (discovery)</Typography>
      </Box>
      {value.usePatternMatching && (
        <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
          <TextField
            size="small" label="Input patterns"
            value={value.inputPatterns.join(', ')}
            onChange={(e) => onChange({ inputPatterns: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })}
            placeholder="input" sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Output patterns"
            value={value.outputPatterns.join(', ')}
            onChange={(e) => onChange({ outputPatterns: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })}
            placeholder="output" sx={{ flex: 1 }}
          />
        </Box>
      )}
    </>
  );
}

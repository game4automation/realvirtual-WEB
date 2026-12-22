// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Box, Typography, Button, TextField, Divider, Checkbox, Collapse, MenuItem, Select, FormControl, InputLabel, FormControlLabel } from '@mui/material';
import { ExpandMore, ExpandLess } from '@mui/icons-material';
import type { TwinCatSettings, TwinCatUpdateMode, TwinCatStringEncoding, ModbusSettings, ModbusWordOrder, ModbusTransport, EthernetIpSettings, EipPlcType, PlcSimAdvancedSettings, PviSettings, PviConnectionType, S7Settings, MitsubishiSettings, WinmodY200Settings } from '../../connect-types';


// ── Edit Interface Dialog ────────────────────────────────────────────

/** TwinCAT-specific fields (nested `twinCat` settings block). */
export function TwinCatFieldsBlock({
  value,
  onChange,
}: {
  value: TwinCatSettings;
  onChange: (patch: Partial<TwinCatSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="AMS NetId" value={value.netId}
        onChange={(e) => onChange({ netId: e.target.value })}
        placeholder="5.78.123.1.1.1" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="ADS Port" value={value.adsPort}
          onChange={(e) => onChange({ adsPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="twincat-mode-label">Mode</InputLabel>
          <Select
            labelId="twincat-mode-label"
            label="Mode"
            value={value.mode}
            onChange={(e) => onChange({ mode: e.target.value as TwinCatUpdateMode })}
          >
            <MenuItem value="SumCommand">Sum Command</MenuItem>
            <MenuItem value="OnChange">On Change</MenuItem>
            <MenuItem value="Cyclic">Cyclic</MenuItem>
          </Select>
        </FormControl>
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="twincat-string-encoding-label">String encoding</InputLabel>
          <Select
            labelId="twincat-string-encoding-label"
            label="String encoding"
            value={value.stringEncoding ?? 'Latin1'}
            onChange={(e) => onChange({ stringEncoding: e.target.value as TwinCatStringEncoding })}
            inputProps={{ 'aria-describedby': 'twincat-string-encoding-help' }}
          >
            <MenuItem value="Latin1">Latin-1 (ISO-8859-1)</MenuItem>
            <MenuItem value="Utf8">UTF-8</MenuItem>
          </Select>
        </FormControl>
      </Box>
      <Typography id="twincat-string-encoding-help" sx={{ fontSize: 12, color: 'text.secondary', mb: 1 }}>
        Encoding of STRING symbols in the PLC project. WSTRING is always UTF-16 (UCS-2).
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.useEmbeddedRouter} onChange={(e) => onChange({ useEmbeddedRouter: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Use embedded AMS router</Typography>
      </Box>
      {value.useEmbeddedRouter && (
        <>
          <TextField
            fullWidth size="small" label="PLC IP address"
            value={value.targetAddress ?? ''}
            onChange={(e) => onChange({ targetAddress: e.target.value })}
            placeholder="192.168.1.10"
            helperText="Needed when the AMS NetId is not the PLC's IP address"
            sx={{ mb: 1 }}
          />
          <TextField
            fullWidth size="small" label="Router local NetId (optional)"
            value={value.routerLocalNetId ?? ''}
            onChange={(e) => onChange({ routerLocalNetId: e.target.value || null })}
            placeholder="127.0.0.1.1.1"
            helperText="The NetId the PLC's route names for this CONNECT host"
            sx={{ mb: 1 }}
          />
        </>
      )}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.writeAllInputsOnStart} onChange={(e) => onChange({ writeAllInputsOnStart: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Write all inputs on start</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
        <Checkbox size="small" checked={value.readAllOutputsOnStart} onChange={(e) => onChange({ readAllOutputsOnStart: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Read all outputs on start</Typography>
      </Box>
      <TextField
        fullWidth size="small" label="Max sub-commands (Sum Command mode)"
        value={value.maxSubCommands}
        onChange={(e) => onChange({ maxSubCommands: parseInt(e.target.value, 10) || 0 })}
        sx={{ mb: 1 }}
      />
    </>
  );
}

/** Modbus-specific fields (nested `modbus` settings block) — shared by `Modbus` (client) and `ModbusServer`. */
export function ModbusFieldsBlock({
  value,
  onChange,
  isServerMode,
}: {
  value: ModbusSettings;
  onChange: (patch: Partial<ModbusSettings>) => void;
  isServerMode: boolean;
}) {
  return (
    <>
      <TextField
        fullWidth size="small"
        label={isServerMode ? 'Bind Address (0.0.0.0 = all interfaces)' : 'Host'}
        value={value.host}
        onChange={(e) => onChange({ host: e.target.value })}
        placeholder={isServerMode ? '0.0.0.0' : '192.168.1.60'}
        sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Unit Id" value={value.unitId}
          onChange={(e) => onChange({ unitId: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="modbus-wordorder-label">Word Order</InputLabel>
          <Select
            labelId="modbus-wordorder-label" label="Word Order"
            value={value.wordOrder}
            onChange={(e) => onChange({ wordOrder: e.target.value as ModbusWordOrder })}
          >
            <MenuItem value="ABCD">ABCD (big-endian)</MenuItem>
            <MenuItem value="CDAB">CDAB (word-swapped)</MenuItem>
            <MenuItem value="BADC">BADC (byte-swapped)</MenuItem>
            <MenuItem value="DCBA">DCBA (little-endian)</MenuItem>
          </Select>
        </FormControl>
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="modbus-transport-label">Transport</InputLabel>
          <Select
            labelId="modbus-transport-label" label="Transport"
            value={value.transport}
            onChange={(e) => onChange({ transport: e.target.value as ModbusTransport })}
          >
            <MenuItem value="Tcp">TCP</MenuItem>
            <MenuItem value="Rtu" disabled>RTU (not yet implemented)</MenuItem>
          </Select>
        </FormControl>
      </Box>
      {!isServerMode && (
        <TextField
          fullWidth size="small" label="Connection timeout (ms)" value={value.connectionTimeoutMs}
          onChange={(e) => onChange({ connectionTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ mb: 1 }}
        />
      )}
    </>
  );
}

/** EtherNet/IP-specific fields (nested `ethernetIp` settings block). */
export function EthernetIpFieldsBlock({
  value,
  onChange,
}: {
  value: EthernetIpSettings;
  onChange: (patch: Partial<EthernetIpSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Gateway" value={value.gateway}
        onChange={(e) => onChange({ gateway: e.target.value })}
        placeholder="10.10.10.10" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Path" value={value.path}
          onChange={(e) => onChange({ path: e.target.value })}
          placeholder="1,0 (empty for Micro800)" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Timeout (ms)" value={value.timeoutMs}
          onChange={(e) => onChange({ timeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <FormControl fullWidth size="small" sx={{ mb: 1 }}>
        <InputLabel id="eip-plctype-label">PLC Type</InputLabel>
        <Select
          labelId="eip-plctype-label" label="PLC Type"
          value={value.plcType}
          onChange={(e) => onChange({ plcType: e.target.value as EipPlcType })}
        >
          <MenuItem value="ControlLogix">ControlLogix / CompactLogix</MenuItem>
          <MenuItem value="Plc5">PLC-5</MenuItem>
          <MenuItem value="Slc500">SLC 500</MenuItem>
          <MenuItem value="LogixPccc">Logix (PCCC)</MenuItem>
          <MenuItem value="Micro800">Micro800</MenuItem>
          <MenuItem value="MicroLogix">MicroLogix</MenuItem>
          <MenuItem value="Omron">Omron</MenuItem>
        </Select>
      </FormControl>
    </>
  );
}

/** Siemens PLCSIM Advanced native-API fields (nested `plcSimAdvanced` settings block, plan-491). */
export function PlcSimAdvancedFieldsBlock({
  value,
  onChange,
}: {
  value: PlcSimAdvancedSettings;
  onChange: (patch: Partial<PlcSimAdvancedSettings>) => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);

  /** One comma-separated regex list field — the three discovery lists share this shape. */
  const regexField = (
    label: string,
    key: 'regExImportSignals' | 'regExSkipSignals' | 'regExSymbolIsInput',
    placeholder: string,
    hint: string,
  ) => (
    <Box key={key} sx={{ mb: 1 }}>
      <TextField
        fullWidth size="small" label={label}
        value={value[key].join(', ')}
        onChange={(e) => onChange({ [key]: e.target.value.split(',').map(part => part.trim()) } as Partial<PlcSimAdvancedSettings>)}
        onBlur={() => onChange({ [key]: value[key].filter(Boolean) } as Partial<PlcSimAdvancedSettings>)}
        placeholder={placeholder}
        sx={{ mb: 0.25 }}
      />
      <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, lineHeight: 1.5 }}>
        {hint}
      </Typography>
    </Box>
  );

  return (
    <>
      <TextField
        fullWidth size="small" label="Instance Name" value={value.instanceName}
        onChange={(e) => onChange({ instanceName: e.target.value })}
        placeholder="PLCSimInstance" sx={{ mb: 0.25 }}
      />
      <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
        Name the instance is registered under in the PLCSIM Advanced Control Panel. CONNECT attaches
        to an existing instance and never creates one.
      </Typography>
      <TextField
        fullWidth size="small" label="Remote address (host[:port], empty = this PC)" value={value.remoteAddress ?? ''}
        onChange={(e) => onChange({ remoteAddress: e.target.value })}
        placeholder="192.168.0.20:50000" sx={{ mb: 0.25 }}
      />
      <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
        Remote PLCSIM Advanced Runtime Manager. The remote PC must allow remote connections in its Control Panel.
      </Typography>
      <FormControlLabel
        sx={{ m: 0, alignItems: 'center' }}
        control={(
          <Checkbox
            size="small"
            checked={value.ensureRunning}
            onChange={(e) => onChange({ ensureRunning: e.target.checked })}
          />
        )}
        label={<Typography sx={{ fontSize: 12 }}>Power on and run the instance on connect</Typography>}
      />
      <Typography sx={{ fontSize: 10, color: 'text.secondary', ml: 4.5, mb: 1, lineHeight: 1.5 }}>
        Off (the default) observes only and never changes the operator&apos;s simulation state.
      </Typography>

      <Button
        size="small"
        color="inherit"
        endIcon={advancedOpen ? <ExpandLess /> : <ExpandMore />}
        aria-expanded={advancedOpen}
        aria-controls="plcsim-advanced-advanced-fields"
        onClick={() => setAdvancedOpen(open => !open)}
        sx={{ px: 0.5, mb: 0.5, color: 'text.secondary', fontSize: 11, textTransform: 'none' }}
      >
        Advanced
      </Button>
      <Collapse in={advancedOpen}>
        <Box id="plcsim-advanced-advanced-fields">
          <TextField
            fullWidth size="small" label="API Path Override" value={value.apiPathOverride}
            onChange={(e) => onChange({ apiPathOverride: e.target.value })}
            placeholder="C:\\Siemens\\Simulation\\Siemens.Simatic.Simulation.Runtime.Api.x64.dll"
            sx={{ mb: 0.25 }}
          />
          <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
            Leave empty to auto-detect the runtime API from the registry installation path.
          </Typography>

          <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)', mb: 1.25 }} />
          <Typography sx={{ fontSize: 11, fontWeight: 600, color: 'text.secondary', mb: 1 }}>
            Discovery
          </Typography>
          <FormControlLabel
            sx={{ m: 0, alignItems: 'center' }}
            control={(
              <Checkbox
                size="small"
                checked={value.hmiTagsOnly}
                onChange={(e) => onChange({ hmiTagsOnly: e.target.checked })}
              />
            )}
            label={<Typography sx={{ fontSize: 12 }}>Browse HMI-visible tags only</Typography>}
          />
          <Typography sx={{ fontSize: 10, color: 'text.secondary', ml: 4.5, mb: 1, lineHeight: 1.5 }}>
            Off browses every tag of the process image and the named blocks. When the instance&apos;s tag
            list exceeds 500 000 entries, CONNECT retries with HMI-visible tags only and reports that
            under <code>tagListFallback</code> in GET /status and in the gateway log.
          </Typography>
          <TextField
            fullWidth size="small" label="Data Block Filter" value={value.dataBlockFilter}
            onChange={(e) => onChange({ dataBlockFilter: e.target.value })}
            placeholder="Data_block_1, Recipe"
            sx={{ mb: 0.25 }}
          />
          <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
            Comma-separated data-block names; quoting is added automatically. Empty = only the blocks used
            by the configured signals (&quot;DB&quot;.Member) are loaded; browsing lists no data block tags then.
          </Typography>
          <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
            Enter data block names above to browse data block tags.
          </Typography>
          {regexField('Import Regexes', 'regExImportSignals', '^Motor.*',
            'Comma-separated. Empty imports every browsed tag.')}
          {regexField('Skip Regexes', 'regExSkipSignals', '.*_internal$',
            'Applied after the import regexes.')}
          {regexField('Input Regexes (viewer to PLC)', 'regExSymbolIsInput', '.*_Cmd$',
            'A matching marker or data-block tag becomes a PLCInput. %I and %Q tags keep the direction of their area.')}
        </Box>
      </Collapse>
    </>
  );
}

/** B&R PVI fields (nested `pvi` settings block, plan-552 §3.1, Windows-only on the gateway). */
export function PviFieldsBlock({
  value,
  onChange,
}: {
  value: PviSettings;
  onChange: (patch: Partial<PviSettings>) => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const isIna = value.connectionType === 'Ina2000';
  /** Integer field: anything unparsable commits 0 (the panel's convention for integer settings). */
  const int = (text: string) => parseInt(text, 10) || 0;

  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="pvi-connection-label">Connection</InputLabel>
          <Select
            labelId="pvi-connection-label"
            label="Connection"
            value={value.connectionType}
            onChange={(e) => onChange({ connectionType: e.target.value as PviConnectionType })}
          >
            <MenuItem value="Ansl">ANSL (TCP)</MenuItem>
            <MenuItem value="Ina2000">INA2000 (TCP/IP)</MenuItem>
          </Select>
        </FormControl>
        <TextField
          size="small" label="Host" value={value.host}
          onChange={(e) => onChange({ host: e.target.value })}
          placeholder="127.0.0.1" sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Port (empty = PVI default)"
          value={value.port ?? ''}
          onChange={(e) => {
            const text = e.target.value.trim();
            onChange({ port: text === '' ? null : int(text) });
          }}
          placeholder={isIna ? '' : '11169'} sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Timeout (ms)" value={value.communicationTimeoutMs}
          onChange={(e) => onChange({ communicationTimeoutMs: int(e.target.value) })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="User" value={value.userName ?? ''}
          onChange={(e) => onChange({ userName: e.target.value || null })}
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
          size="small" label="Refresh (ms)" value={value.refreshTimeMs}
          onChange={(e) => onChange({ refreshTimeMs: int(e.target.value) })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="CPU poll (s)" value={value.cpuStatePollSeconds}
          onChange={(e) => onChange({ cpuStatePollSeconds: int(e.target.value) })}
          sx={{ flex: 1 }}
        />
      </Box>
      {isIna && (
        <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
          <TextField
            size="small" label="Source station" value={value.sourceStation}
            onChange={(e) => onChange({ sourceStation: int(e.target.value) })}
            sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Destination station" value={value.destinationStation}
            onChange={(e) => onChange({ destinationStation: int(e.target.value) })}
            sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Local port (0 = default)" value={value.localPort}
            onChange={(e) => onChange({ localPort: int(e.target.value) })}
            sx={{ flex: 1 }}
          />
        </Box>
      )}
      <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
        Needs B&amp;R PVI on the CONNECT machine (Windows). ANSL for Automation Runtime 4.08 and newer and
        ArSim, INA2000 for older CPUs. Without a PVI licence the runtime stops after two hours.
      </Typography>

      <Button
        size="small"
        color="inherit"
        endIcon={advancedOpen ? <ExpandLess /> : <ExpandMore />}
        aria-expanded={advancedOpen}
        aria-controls="pvi-advanced-fields"
        onClick={() => setAdvancedOpen(open => !open)}
        sx={{ px: 0.5, mb: 0.5, color: 'text.secondary', fontSize: 11, textTransform: 'none' }}
      >
        Advanced
      </Button>
      <Collapse in={advancedOpen}>
        <Box id="pvi-advanced-fields">
          <TextField
            fullWidth size="small" label="PVI path override" value={value.apiPathOverride ?? ''}
            onChange={(e) => onChange({ apiPathOverride: e.target.value || null })}
            placeholder={'C:\\BRAutomation\\PVI\\V6.x\\PVI\\PviServices\\VS2012'}
            sx={{ mb: 0.25 }}
          />
          <Typography sx={{ fontSize: 10, color: 'text.secondary', mx: 0.5, mb: 1, lineHeight: 1.5 }}>
            Folder of BR.AN.PviServices.dll. Leave empty to find it through the PVI installation.
          </Typography>
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <TextField
              size="small" label="Licence poll (s)" value={value.licensePollSeconds}
              onChange={(e) => onChange({ licensePollSeconds: int(e.target.value) })}
              sx={{ flex: 1 }}
            />
            <TextField
              size="small" label="Max browse variables" value={value.maxBrowseVariables}
              onChange={(e) => onChange({ maxBrowseVariables: int(e.target.value) })}
              sx={{ flex: 1 }}
            />
          </Box>
        </Box>
      </Collapse>
    </>
  );
}

/** Siemens S7 optional settings (nested `s7` block, plan-540 Phase 11) — the connection stays in the flat fields. */
export function S7FieldsBlock({
  value,
  onChange,
}: {
  value: S7Settings;
  onChange: (patch: Partial<S7Settings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Connection timeout (ms)" value={value.connectionTimeoutMs}
        onChange={(e) => onChange({ connectionTimeoutMs: parseInt(e.target.value, 10) || 0 })}
        sx={{ mt: 1, mb: 1 }}
      />
      <TextField
        fullWidth size="small" label="TIA symbol table .sdf (path on the CONNECT machine)" value={value.symbolTable}
        onChange={(e) => onChange({ symbolTable: e.target.value })}
        sx={{ mb: 0.5 }}
      />
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal discovery (Browse) lists the symbols of this table.
      </Typography>
    </>
  );
}

/** Mitsubishi MELSEC MC 3E fields (nested `mitsubishi` settings block, plan-540 Phase 5). */
export function MitsubishiFieldsBlock({
  value,
  onChange,
}: {
  value: MitsubishiSettings;
  onChange: (patch: Partial<MitsubishiSettings>) => void;
}) {
  const [importOpen, setImportOpen] = useState(false);

  /** One CSV import filter checkbox — the device-class switches share this shape. */
  const importToggle = (
    key: 'importPhysicalInputs' | 'importPhysicalOutputs' | 'importInternalRelays' | 'importDataRegisters'
      | 'importTimers' | 'importCounters' | 'importStateRelays' | 'importSpecialDevices',
    label: string,
  ) => (
    <Box key={key} sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flex: '1 1 45%' }}>
      <Checkbox size="small" checked={value[key]} onChange={(e) => onChange({ [key]: e.target.checked } as Partial<MitsubishiSettings>)} />
      <Typography sx={{ fontSize: 12 }}>{label}</Typography>
    </Box>
  );

  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Host" value={value.host}
          onChange={(e) => onChange({ host: e.target.value })}
          placeholder="192.168.3.39" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <TextField
        fullWidth size="small" label="Connection timeout (ms)" value={value.connectionTimeoutMs}
        onChange={(e) => onChange({ connectionTimeoutMs: parseInt(e.target.value, 10) || 0 })}
        sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.optimizeBatchReads} onChange={(e) => onChange({ optimizeBatchReads: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Batch neighbouring devices into one read</Typography>
      </Box>
      {value.optimizeBatchReads && (
        <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
          <TextField
            size="small" label="Max gap" value={value.maxGapSize}
            onChange={(e) => onChange({ maxGapSize: parseInt(e.target.value, 10) || 0 })}
            sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Min batch" value={value.minBatchSize}
            onChange={(e) => onChange({ minBatchSize: parseInt(e.target.value, 10) || 0 })}
            sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Max bits" value={value.maxBatchSizeBits}
            onChange={(e) => onChange({ maxBatchSizeBits: parseInt(e.target.value, 10) || 0 })}
            sx={{ flex: 1 }}
          />
          <TextField
            size="small" label="Max words" value={value.maxBatchSizeWords}
            onChange={(e) => onChange({ maxBatchSizeWords: parseInt(e.target.value, 10) || 0 })}
            sx={{ flex: 1 }}
          />
        </Box>
      )}
      <TextField
        fullWidth size="small" label="GX Works3 device comment CSV (path on the CONNECT machine)"
        value={value.csvFile}
        onChange={(e) => onChange({ csvFile: e.target.value })}
        placeholder="C:\Projects\Line1\comments.csv" sx={{ mb: 0.5 }}
      />
      <Button
        size="small"
        color="inherit"
        endIcon={importOpen ? <ExpandLess /> : <ExpandMore />}
        aria-expanded={importOpen}
        aria-controls="mitsubishi-import-fields"
        onClick={() => setImportOpen(open => !open)}
        sx={{ px: 0.5, mb: 0.5, color: 'text.secondary', fontSize: 11, textTransform: 'none' }}
      >
        CSV import options
      </Button>
      <Collapse in={importOpen}>
        <Box id="mitsubishi-import-fields">
          <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
            <TextField
              size="small" label="Max devices" value={value.maxImportDevices}
              onChange={(e) => onChange({ maxImportDevices: parseInt(e.target.value, 10) || 0 })}
              sx={{ flex: 1 }}
            />
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flex: 1 }}>
              <Checkbox size="small" checked={value.importComments} onChange={(e) => onChange({ importComments: e.target.checked })} />
              <Typography sx={{ fontSize: 12 }}>Comments as signal names</Typography>
            </Box>
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
            <Checkbox size="small" checked={value.validateDeviceAddresses} onChange={(e) => onChange({ validateDeviceAddresses: e.target.checked })} />
            <Typography sx={{ fontSize: 12 }}>Skip devices outside the address limits</Typography>
          </Box>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', mb: 1 }}>
            {importToggle('importPhysicalInputs', 'Inputs (X)')}
            {importToggle('importPhysicalOutputs', 'Outputs (Y)')}
            {importToggle('importInternalRelays', 'Internal relays (M)')}
            {importToggle('importDataRegisters', 'Data registers (D)')}
            {importToggle('importTimers', 'Timers (T)')}
            {importToggle('importCounters', 'Counters (C)')}
            {importToggle('importStateRelays', 'State relays (S)')}
            {importToggle('importSpecialDevices', 'Special devices (SM/SD)')}
          </Box>
        </Box>
      </Collapse>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses are MELSEC devices (M0, X1F, D100, D200:float). X, Y and W are hexadecimal.
      </Typography>
    </>
  );
}

/** WINMOD Y200 shared-memory fields (nested `winmodY200` settings block, plan-540 Phase 8). */
export function WinmodY200FieldsBlock({
  value,
  onChange,
}: {
  value: WinmodY200Settings;
  onChange: (patch: Partial<WinmodY200Settings>) => void;
}) {
  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Shared Memory Name" value={value.sharedMemoryName}
          onChange={(e) => onChange({ sharedMemoryName: e.target.value })}
          placeholder="Y200" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Mutex Name" value={value.mutexName}
          onChange={(e) => onChange({ mutexName: e.target.value })}
          placeholder="<name>_Mutex" sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Mutex timeout (ms)" value={value.mutexTimeoutMs}
          onChange={(e) => onChange({ mutexTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Keep-alive (s, 0 = off)" value={value.keepAliveSeconds}
          onChange={(e) => onChange({ keepAliveSeconds: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <TextField
        fullWidth size="small" label="WINMOD signal list (path on the CONNECT machine)"
        value={value.signalList}
        onChange={(e) => onChange({ signalList: e.target.value })}
        sx={{ mb: 0.5 }}
      />
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        WINMOD creates the shared memory; CONNECT attaches to it on the same Windows machine.
        Signal addresses: MB&lt;n&gt;.&lt;bit&gt;, MB&lt;n&gt;, MI&lt;n&gt;, MD&lt;n&gt;, MF&lt;n&gt;.
      </Typography>
    </>
  );
}

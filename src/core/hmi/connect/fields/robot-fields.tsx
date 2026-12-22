// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Box, Typography, TextField, Checkbox, MenuItem, Select, FormControl, InputLabel } from '@mui/material';
import type { FestoSettings, FanucSettings, YaskawaSettings, StaubliSettings, DensoSettings, DensoControllerType, AbbRobotStudioSettings, KukaSettings, KukaRsiSettings, UniversalRobotsSettings, IgusRebelSettings, RoboDkSettings, WandelbotsNovaSettings } from '../../connect-types';
import { DecimalTextField } from './field-controls';


/** Festo-specific fields (nested `festo` settings block). */
export function FestoFieldsBlock({
  value,
  onChange,
}: {
  value: FestoSettings;
  onChange: (patch: Partial<FestoSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Host" value={value.host}
        onChange={(e) => onChange({ host: e.target.value })}
        placeholder="192.168.1.10" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="RSC Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flex: 1 }}>
          <Checkbox size="small" checked={value.useTls} onChange={(e) => onChange({ useTls: e.target.checked })} />
          <Typography sx={{ fontSize: 12 }}>Use TLS</Typography>
        </Box>
      </Box>
      {value.useTls && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
          <Checkbox size="small" checked={value.validateCertificate} onChange={(e) => onChange({ validateCertificate: e.target.checked })} />
          <Typography sx={{ fontSize: 12 }}>Validate certificate (off accepts a self-signed PLCnext certificate)</Typography>
        </Box>
      )}
      <DecimalTextField
        label="Connection timeout (s)" value={value.connectionTimeoutSeconds}
        onCommit={(connectionTimeoutSeconds) => onChange({ connectionTimeoutSeconds })}
        sx={{ mb: 1, width: '100%' }}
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
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.useSubscription} onChange={(e) => onChange({ useSubscription: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Use subscription (falls back to polling)</Typography>
      </Box>
      {value.useSubscription && (
        <TextField
          fullWidth size="small" label="Subscription cycle (ms)"
          value={value.subscriptionCycleMs}
          onChange={(e) => onChange({ subscriptionCycleMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ mb: 1 }}
        />
      )}
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Only one Festo (PLCnext RSC) interface per CONNECT process — connect a second PLCnext via OPC UA.
      </Typography>
    </>
  );
}

/** FANUC-specific fields (nested `fanuc` settings block). */
export function FanucFieldsBlock({
  value,
  onChange,
}: {
  value: FanucSettings;
  onChange: (patch: Partial<FanucSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Address (127.0.0.1 for RoboGuide on this PC)" value={value.address}
        onChange={(e) => onChange({ address: e.target.value })}
        placeholder="127.0.0.1" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Port (RoboGuide: robot 1 = 60008, robot 2 = 60009, …)" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses are FANUC signal names (do4, di3, ui1, …). Axes &gt; 0 publishes joint positions
        as axis1…axisN float signals.
      </Typography>
    </>
  );
}

/** Yaskawa pulse calibration is controller-specific; missing values disable axis signals. */
export function YaskawaFieldsBlock({ value, onChange }: {
  value: YaskawaSettings;
  onChange: (patch: Partial<YaskawaSettings>) => void;
}) {
  const [pulseText, setPulseText] = useState(() => value.pulsesPerDegree.join(', '));
  const calibration = pulseText.trim() === '' ? [] : pulseText.split(',').map(part => Number(part.trim()));
  const validCalibration = calibration.length === value.axisCount && calibration.every(n => Number.isFinite(n) && n > 0);
  return (
    <>
      <TextField fullWidth size="small" label="Address" value={value.address}
        onChange={e => onChange({ address: e.target.value })} sx={{ mb: 1 }} />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField size="small" label="HSES Port" value={value.port}
          onChange={e => onChange({ port: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
        <TextField size="small" label="Axes (0–8)" value={value.axisCount}
          onChange={e => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
        <TextField size="small" label="Timeout (ms)" value={value.timeoutMs}
          onChange={e => onChange({ timeoutMs: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
      </Box>
      <TextField fullWidth size="small" label="Pulses per degree (one value per axis)" value={pulseText}
        error={pulseText.trim() !== '' && !validCalibration}
        helperText="Comma-separated positive values in axis order. Without a valid value for every axis, axis signals are not registered."
        onChange={e => {
          const text = e.target.value;
          setPulseText(text);
          const values = text.trim() === '' ? [] : text.split(',').map(part => Number(part.trim()));
          onChange({ pulsesPerDegree: values.every(Number.isFinite) ? values : [] });
        }} sx={{ mb: 1 }} />
    </>
  );
}

/** Staubli V1 exposes only PLC outputs. Null keeps stored credentials; an empty string clears. */
export function StaubliFieldsBlock({ value, onChange }: {
  value: StaubliSettings;
  onChange: (patch: Partial<StaubliSettings>) => void;
}) {
  return (
    <>
      <TextField fullWidth size="small" label="Address" value={value.address}
        onChange={e => onChange({ address: e.target.value })} sx={{ mb: 1 }} />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField size="small" label="SOAP Port (0 = automatic)" value={value.port}
          onChange={e => onChange({ port: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
        <TextField size="small" label="Axes (0–6)" value={value.axisCount}
          onChange={e => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField size="small" label="Username" value={value.username ?? ''}
          onChange={e => onChange({ username: e.target.value })} sx={{ flex: 1 }} />
        <TextField size="small" label="Password" type="password" value={value.password ?? ''}
          onChange={e => onChange({ password: e.target.value })} sx={{ flex: 1 }} />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'text.secondary', mb: 1 }}>
        Leave untouched to keep stored credentials. Enter a value and clear the field to delete it.
      </Typography>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField size="small" label="Timeout (ms)" value={value.timeoutMs}
          onChange={e => onChange({ timeoutMs: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
        <TextField size="small" label="Robot index (0-based)" value={value.robotIndex}
          onChange={e => onChange({ robotIndex: parseInt(e.target.value, 10) || 0 })} sx={{ flex: 1 }} />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'text.secondary', mb: 1 }}>
        Joint positions, I/O and running status are read-only PLC outputs. Joint positions are in degrees.
      </Typography>
    </>
  );
}

/** Denso-specific fields (nested `denso` settings block). */
export function DensoFieldsBlock({
  value,
  onChange,
}: {
  value: DensoSettings;
  onChange: (patch: Partial<DensoSettings>) => void;
}) {
  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Host" value={value.host}
          onChange={(e) => onChange({ host: e.target.value })}
          placeholder="127.0.0.1" sx={{ flex: 2 }}
        />
        <FormControl size="small" sx={{ flex: 1 }}>
          <InputLabel id="denso-ct-label">Controller</InputLabel>
          <Select
            labelId="denso-ct-label" label="Controller"
            value={value.controllerType}
            onChange={(e) => onChange({ controllerType: e.target.value as DensoControllerType })}
          >
            <MenuItem value="RC8">RC8</MenuItem>
            <MenuItem value="RC9">RC9</MenuItem>
          </Select>
        </FormControl>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Controller Name" value={value.controllerName}
          onChange={(e) => onChange({ controllerName: e.target.value })}
          placeholder="Robot1" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ width: 80 }}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.connectRealRobot} onChange={(e) => onChange({ connectRealRobot: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Connect to real robot (instead of WinCaps VRC)</Typography>
      </Box>
      {!value.connectRealRobot && (
        <TextField
          fullWidth size="small" label="WinCaps project (.WPJ path on the CONNECT machine)"
          value={value.wincapsProject}
          onChange={(e) => onChange({ wincapsProject: e.target.value })}
          placeholder="C:\Projects\Cell1\Cell1.WPJ" sx={{ mb: 1 }}
        />
      )}
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses are VRC symbols: IO&lt;n&gt; (bool), I&lt;n&gt; (int), F&lt;n&gt; (float), S&lt;n&gt; (string),
        P&lt;n&gt; (position as .x/.y/.z/.rx/.ry/.rz), axis&lt;N&gt; (joint).
      </Typography>
    </>
  );
}

/** ABB RobotStudio-specific fields (nested `abbRobotStudio` settings block). */
export function AbbRobotStudioFieldsBlock({
  value,
  onChange,
}: {
  value: AbbRobotStudioSettings;
  onChange: (patch: Partial<AbbRobotStudioSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Shared Memory Name" value={value.sharedMemoryName}
        onChange={(e) => onChange({ sharedMemoryName: e.target.value })}
        placeholder="SIMITShared Memory" sx={{ mb: 1 }}
      />
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        CONNECT creates the SIMIT shared memory; attach RobotStudio&apos;s SIMIT connection to it.
        Same machine only. Joint* float outputs arrive in rad and are exposed in deg.
      </Typography>
    </>
  );
}

/** KUKA OfficeLite Y200 TCP fields (nested `kuka` settings block, plan-540 Phase 1). */
export function KukaFieldsBlock({
  value,
  onChange,
}: {
  value: KukaSettings;
  onChange: (patch: Partial<KukaSettings>) => void;
}) {
  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Host (OC_Assistant_OfficeLite)" value={value.host}
          onChange={(e) => onChange({ host: e.target.value })}
          placeholder="127.0.0.1" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Digital signals ($IN/$OUT)" value={value.maxDigitalSignals}
          onChange={(e) => onChange({ maxDigitalSignals: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Connect timeout (ms)" value={value.connectTimeoutMs}
          onChange={(e) => onChange({ connectTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses: in&lt;N&gt; = $IN[N], out&lt;N&gt; = $OUT[N], axis&lt;N&gt; = joint N in degrees.
      </Typography>
    </>
  );
}

/** KUKA iiQKA / RSI Ethernet fields (nested `kukaRsi` settings block, plan-540 Phase 2). */
export function KukaRsiFieldsBlock({
  value,
  onChange,
}: {
  value: KukaRsiSettings;
  onChange: (patch: Partial<KukaRsiSettings>) => void;
}) {
  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Listen IP" value={value.listenIp}
          onChange={(e) => onChange({ listenIp: e.target.value })}
          placeholder="0.0.0.0" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="RSI Port" value={value.rsiPort}
          onChange={(e) => onChange({ rsiPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="RSI cycle (ms)" value={value.cycleMs}
          onChange={(e) => onChange({ cycleMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Axis position tag" value={value.axisPosTag}
          onChange={(e) => onChange({ axisPosTag: e.target.value })}
          placeholder="AIPos" sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Digital channels" value={value.digitalChannels}
          onChange={(e) => onChange({ digitalChannels: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Analog channels" value={value.analogChannels}
          onChange={(e) => onChange({ analogChannels: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Receive timeout (ms)" value={value.receiveTimeoutMs}
          onChange={(e) => onChange({ receiveTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Max timeouts in a row" value={value.maxConsecutiveTimeouts}
          onChange={(e) => onChange({ maxConsecutiveTimeouts: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.echoIpoc} onChange={(e) => onChange({ echoIpoc: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Echo IPOC in every answer</Typography>
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        CONNECT is the UDP server the RSI context sends to. Signal addresses: digin&lt;N&gt;, digout&lt;N&gt;,
        anain&lt;N&gt;, anaout&lt;N&gt;, axis&lt;N&gt;.
      </Typography>
    </>
  );
}

/** Universal Robots RTDE fields (nested `universalRobots` settings block, plan-540 Phase 3). */
export function UniversalRobotsFieldsBlock({
  value,
  onChange,
}: {
  value: UniversalRobotsSettings;
  onChange: (patch: Partial<UniversalRobotsSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Host (URSim or UR controller)" value={value.host}
        onChange={(e) => onChange({ host: e.target.value })}
        placeholder="192.168.0.4" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="RTDE Port" value={value.rtdePort}
          onChange={(e) => onChange({ rtdePort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Secondary Port" value={value.secondaryPort}
          onChange={(e) => onChange({ secondaryPort: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <DecimalTextField
          label="Frequency (Hz)" value={value.outputFrequency}
          onCommit={(outputFrequency) => onChange({ outputFrequency })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Connect timeout (ms)" value={value.connectTimeoutMs}
          onChange={(e) => onChange({ connectTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses: do&lt;N&gt; / cdo&lt;N&gt; (outputs), di&lt;N&gt; / cdi&lt;N&gt; (inputs, N = 0…7),
        axis&lt;N&gt;, status, runtime.
      </Typography>
    </>
  );
}

/** igus ReBeL (iRC via CRI) fields (nested `igusRebel` settings block, plan-540 Phase 4). */
export function IgusRebelFieldsBlock({
  value,
  onChange,
}: {
  value: IgusRebelSettings;
  onChange: (patch: Partial<IgusRebelSettings>) => void;
}) {
  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Host (iRC)" value={value.host}
          onChange={(e) => onChange({ host: e.target.value })}
          placeholder="192.168.3.11" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Speed override (%)" value={value.speed}
          onChange={(e) => onChange({ speed: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <DecimalTextField
          label="Joint velocity (%)" value={value.jointVelocityPercent}
          onCommit={(jointVelocityPercent) => onChange({ jointVelocityPercent })}
          sx={{ flex: 1 }}
        />
        <DecimalTextField
          label="Cartesian velocity (mm/s)" value={value.cartVelocityMmPerSec}
          onCommit={(cartVelocityMmPerSec) => onChange({ cartVelocityMmPerSec })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Connect timeout (ms)" value={value.connectTimeoutMs}
          onChange={(e) => onChange({ connectTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Alive timeout (ms)" value={value.aliveTimeoutMs}
          onChange={(e) => onChange({ aliveTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.activateOnConnect} onChange={(e) => onChange({ activateOnConnect: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Activate the robot on connect (SetActive)</Typography>
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses: axis&lt;N&gt;, dout&lt;N&gt;, gsig&lt;N&gt;, cmd:override, cmd:active, cmd:movejoint, cmd:movecart.
      </Typography>
    </>
  );
}

/** RoboDK API fields (nested `roboDk` settings block, plan-540 Phase 9). */
export function RoboDkFieldsBlock({
  value,
  onChange,
}: {
  value: RoboDkSettings;
  onChange: (patch: Partial<RoboDkSettings>) => void;
}) {
  return (
    <>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Host (PC running RoboDK)" value={value.host}
          onChange={(e) => onChange({ host: e.target.value })}
          placeholder="localhost" sx={{ flex: 2 }}
        />
        <TextField
          size="small" label="Port" value={value.port}
          onChange={(e) => onChange({ port: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Robot name (empty = first)" value={value.robotName}
          onChange={(e) => onChange({ robotName: e.target.value })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Program name" value={value.programName}
          onChange={(e) => onChange({ programName: e.target.value })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Parameter poll (ms)" value={value.paramPollMs}
          onChange={(e) => onChange({ paramPollMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <DecimalTextField
          label="Simulation speed" value={value.simulationSpeed}
          onCommit={(simulationSpeed) => onChange({ simulationSpeed })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.runProgramOnConnect} onChange={(e) => onChange({ runProgramOnConnect: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Start the program on the first connect</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.loopProgram} onChange={(e) => onChange({ loopProgram: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Loop the program</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.stopProgramOnDisconnect} onChange={(e) => onChange({ stopProgramOnDisconnect: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Stop the program on disconnect</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.forceSimulateRunMode} onChange={(e) => onChange({ forceSimulateRunMode: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Switch RoboDK to simulation run mode</Typography>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Connect timeout (ms)" value={value.connectTimeoutMs}
          onChange={(e) => onChange({ connectTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Response timeout (ms)" value={value.responseTimeoutMs}
          onChange={(e) => onChange({ responseTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        RoboDK must already run with the station open. Program and station changes need Allow Web → PLC writes.
      </Typography>
    </>
  );
}

/** Wandelbots NOVA fields (nested `wandelbotsNova` settings block, plan-540 Phase 10). */
export function WandelbotsNovaFieldsBlock({
  value,
  onChange,
}: {
  value: WandelbotsNovaSettings;
  onChange: (patch: Partial<WandelbotsNovaSettings>) => void;
}) {
  return (
    <>
      <TextField
        fullWidth size="small" label="Server URL" value={value.server}
        onChange={(e) => onChange({ server: e.target.value })}
        placeholder="http://localhost" sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Cell" value={value.cell}
          onChange={(e) => onChange({ cell: e.target.value })}
          placeholder="cell" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Motion group" value={value.motionGroup}
          onChange={(e) => onChange({ motionGroup: e.target.value })}
          placeholder="0@ur10e" sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Controller (optional)" value={value.controller}
          onChange={(e) => onChange({ controller: e.target.value })}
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
      <TextField
        fullWidth size="small" label="Access token (wins over username / password)" type="password"
        value={value.token ?? ''}
        onChange={(e) => onChange({ token: e.target.value || null })}
        sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
        <TextField
          size="small" label="Axes" value={value.axisCount}
          onChange={(e) => onChange({ axisCount: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Stream rate (ms)" value={value.streamRateMs}
          onChange={(e) => onChange({ streamRateMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
        <TextField
          size="small" label="Response timeout (ms)" value={value.responseTimeoutMs}
          onChange={(e) => onChange({ responseTimeoutMs: parseInt(e.target.value, 10) || 0 })}
          sx={{ flex: 1 }}
        />
      </Box>
      <TextField
        fullWidth multiline minRows={3} maxRows={8} size="small" label="Wandelscript program (prog:run)"
        value={value.programTemplate}
        onChange={(e) => onChange({ programTemplate: e.target.value })}
        sx={{ mb: 1 }}
      />
      <TextField
        fullWidth size="small" label="Program timeout (s)" value={value.programTimeoutSeconds}
        onChange={(e) => onChange({ programTimeoutSeconds: parseInt(e.target.value, 10) || 0 })}
        sx={{ mb: 1 }}
      />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.startProgramOnConnect} onChange={(e) => onChange({ startProgramOnConnect: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Start the program on the first connect</Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Checkbox size="small" checked={value.loopProgram} onChange={(e) => onChange({ loopProgram: e.target.checked })} />
        <Typography sx={{ fontSize: 12 }}>Loop the program</Typography>
      </Box>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 1 }}>
        Signal addresses: axis&lt;N&gt;, io:&lt;name&gt;, prog:run, prog:stop, prog:loop.
      </Typography>
    </>
  );
}

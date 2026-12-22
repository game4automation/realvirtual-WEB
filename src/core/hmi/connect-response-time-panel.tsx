// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { Button, Select, Tooltip, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { InspectorRow } from './rv-inspector-row';
import { InspectorActionRow, InspectorSubheader, inspectorActionButtonSx } from './rv-inspector-blocks';
import { DragNumberField } from './DragNumberField';
import { formatDecimal, parseDecimal } from './rv-number-format';
import { FS, INK_MID, MONO } from './shared-sx';
import { useCommandView } from './rv-command-view';
import { ensureConnectCommandsRegistered } from './connect-commands';
import { getConnectSnapshot, subscribeConnectStore } from './connect-store';
import { connectRestFetch } from './connect-rest';
import { getLoopProbeSnapshot, subscribeLoopProbe, observeLoopProbe, patchLoopProbeDraft, LOOP_PROBE_LIMITS, type LoopProbeArgs, type LoopProbeStatus } from './connect-loop-probe';

const textSx = { fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere' } as const;
const measureSx = { ...textSx, fontFamily: MONO } as const;

export function LoopProbeResult({ status }: { status: LoopProbeStatus }) {
  const noAnswer = status.reason === 'no answer' || (status.completed > 0 && status.samples === 0 && status.timeouts > 0);
  return <>
    <InspectorRow label="Progress" fullWidthField><Typography role="status" sx={measureSx}>
      {status.state === 'running' ? `${formatDecimal(status.completed)} / ${formatDecimal(status.requested)}` : status.state}
    </Typography></InspectorRow>
    {(['meanMs', 'minMs', 'maxMs', 'p95Ms'] as const).map((key, i) => <InspectorRow key={key} label={['Mean', 'Min', 'Max', 'P95'][i]}>
      <Typography sx={measureSx}>{status[key] == null ? '—' : `${formatDecimal(status[key], 1)} ms`}</Typography>
    </InspectorRow>)}
    <InspectorRow label="Result" fullWidthField><Typography sx={measureSx}>
      {formatDecimal(status.samples)} samples, {formatDecimal(status.timeouts)} timeouts{status.performance ? `, performance ${status.performance}` : ''}
    </Typography></InspectorRow>
    {(noAnswer || status.reason) && <InspectorRow label="" fullWidthField><Typography role="alert" sx={textSx}>
      {noAnswer ? `No answer on ${status.inSignal}. Is the model loaded and does a component write this signal?` : status.reason}
    </Typography></InspectorRow>}
  </>;
}

/** Loaded and mounted only when Response time is expanded in CONNECT Settings. */
export function ConnectResponseTimePanel({ viewer, showHeading = true }: { viewer?: RVViewer; showHeading?: boolean }) {
  ensureConnectCommandsRegistered();
  const gateway = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const probe = useSyncExternalStore(subscribeLoopProbe, getLoopProbeSnapshot);
  const { draft } = probe;
  const { outSignal, inSignal } = draft;
  const [types, setTypes] = useState<Record<string, string>>({});
  const [signalError, setSignalError] = useState<string | null>(null);
  const args: LoopProbeArgs = { outSignal, inSignal, samples: parseDecimal(draft.samples) ?? NaN,
    pauseMs: parseDecimal(draft.pauseMs) ?? NaN, timeoutMs: parseDecimal(draft.timeoutMs) ?? NaN };
  const measure = useCommandView({ id: 'connect.loopProbe.run', args: () => args, ...(viewer ? { viewer } : {}) });
  const connected = gateway.state === 'connected' && !gateway.gatewayUnreachable;

  useEffect(() => {
    setTypes({}); setSignalError(null);
    if (!connected) return;
    const controller = new AbortController();
    void connectRestFetch(`${gateway.serverUrl}/signals`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error(`Could not load signals (HTTP ${response.status}).`);
      const body = await response.json() as { types?: Record<string, string> };
      if (!controller.signal.aborted) setTypes(body.types ?? {});
    }).catch(err => { if (!controller.signal.aborted) setSignalError(err instanceof Error ? err.message : 'Could not load signals.'); });
    return () => controller.abort();
  }, [connected, gateway.serverUrl, gateway.interfaces]);

  useLayoutEffect(() => {
    if (!connected) return;
    return observeLoopProbe(viewer);
  }, [connected, gateway.serverUrl, viewer]);

  const status = probe.serverUrl === gateway.serverUrl ? probe.status : null;
  const busy = probe.starting || probe.checking || status?.state === 'running';
  const picker = (label: string, value: string, set: (v: string) => void, type: string) => <InspectorRow label={label} fullWidthField>
    <Select native size="small" value={value} disabled={!connected || busy} inputProps={{ 'aria-label': label }}
      onChange={e => set(e.target.value)} sx={{ fontSize: FS.label, flex: 1, minWidth: 0 }}>
      <option value="">Select signal</option>
      {Object.keys(types).filter(name => types[name].toLowerCase() === type.toLowerCase()).sort().map(name => <option key={name} value={name}>{name}</option>)}
    </Select>
  </InspectorRow>;
  return <>
    {showHeading && <InspectorSubheader>Response time</InspectorSubheader>}
    {picker('Output signal', outSignal, value => patchLoopProbeDraft({ outSignal: value }, gateway.serverUrl), 'PLCOutputBool')}
    {picker('Input signal', inSignal, value => patchLoopProbeDraft({ inSignal: value }, gateway.serverUrl), 'PLCInputBool')}
    {(Object.keys(LOOP_PROBE_LIMITS) as (keyof typeof LOOP_PROBE_LIMITS)[]).map(key => {
      const spec = LOOP_PROBE_LIMITS[key];
      return <InspectorRow key={key} label={spec.label}>
        <DragNumberField compact ariaLabel={spec.label} value={draft[key]} min={spec.min} max={spec.max} step={1}
          unit={key === 'samples' ? undefined : 'ms'} disabled={busy}
          onValueChange={value => patchLoopProbeDraft({ [key]: value }, gateway.serverUrl)} onCommit={() => {}} />
      </InspectorRow>;
    })}
    <InspectorActionRow><Tooltip title={measure.reason ?? ''}><span>
      <Button {...measure.dataAttrs} sx={inspectorActionButtonSx} disabled={measure.disabled} onClick={measure.onClick}>Measure</Button>
    </span></Tooltip></InspectorActionRow>
    {measure.reason && <InspectorRow label="" fullWidthField><Typography sx={textSx}>{measure.reason}</Typography></InspectorRow>}
    {(signalError || (probe.serverUrl === gateway.serverUrl && (probe.error || probe.statusError))) && <InspectorRow label="" fullWidthField>
      <Typography role="alert" sx={textSx}>{signalError || probe.error || probe.statusError}</Typography>
    </InspectorRow>}
    {status && status.state !== 'idle' && <LoopProbeResult status={status} />}
  </>;
}

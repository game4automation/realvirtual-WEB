// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Alert, Box, Button, Checkbox, FormControl, FormControlLabel, InputLabel, Select, TextField, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { RobotExportFile } from '../robot-program/rv-robot-postprocessor';
import type { RobotVendorInfo, RobotVendorOption } from '../robot-program/rv-robot-vendors';
import type { IkProgramExportArgs } from '../../plugins/mcp-bridge/rv-mcp-robot-program-export';
import { FloatingPanel } from './FloatingPanel';
import { commandRegistry } from './rv-command-registry';
import { CODE_SX, FS } from './shared-sx';
import { NumberEditor } from './rv-field-editors';
import { getConnectSnapshot, subscribeConnectStore } from './connect-state';
import { resolveRobotExportPath, robotExportWindowFor, type RobotExportWindowTarget } from './robot-export-window-store';
import { ACTIVITY_BAR_WIDTH, BOTTOM_BAR_HEIGHT, FLOATING_TOP_MARGIN, TITLE_BAR_HEIGHT } from './layout-constants';
import { clientToCSS, getCSSViewportSize } from './panel-anchor-store';
import { useCustomBranding } from './branding-store';
import { useHmiVisible } from './hmi-visibility-store';

type OptionValues = Record<string, string | number | boolean>;
const connectInterfaces = () => getConnectSnapshot().interfaces;

/** Presentation only: inspect the same target IO and linked chain the exporter reads. */
function pathUsesSignals(path: RVIKPath | undefined, includeLinkedPaths: boolean): boolean {
  const seen = new Set<RVIKPath>();
  while (path && !seen.has(path)) {
    seen.add(path);
    if (path.SignalStart || path.SignalHold || path.SignalIsStarted || path.SignalEnded
      || path.targets.some(point => point.setSignalAddr || point.waitForSignalAddr
        || (point.PickAndPlace && (point.Pick || point.Place)))) return true;
    path = includeLinkedPaths && !path.LoopPath ? path.nextPath ?? undefined : undefined;
  }
  return false;
}

function VendorOption({ option, value, onChange }: {
  option: RobotVendorOption; value: string | number | boolean;
  onChange: (value: string | number | boolean) => void;
}) {
  const inputId = useId();
  if (option.type === 'boolean') return <FormControlLabel label={option.label}
    control={<Checkbox size="small" checked={value === true} onChange={event => onChange(event.target.checked)} />} />;
  if (option.type === 'number') return <Box>
    <Typography component="label" sx={{ fontSize: FS.body }}>{option.label}</Typography>
    <NumberEditor value={Number(value)} onChange={onChange} ariaLabel={option.label}
      min={option.min} max={option.max} step={option.step} integer={option.integer} liveCommit={false} />
  </Box>;
  if (option.choices) return <FormControl size="small" fullWidth>
    <InputLabel shrink htmlFor={inputId}>{option.label}</InputLabel>
    <Select native notched label={option.label} value={String(value)} onChange={event => onChange(event.target.value)}
      inputProps={{ id: inputId, 'aria-label': option.label }}>
      {option.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
    </Select>
  </FormControl>;
  return <TextField size="small" label={option.label} value={value} onChange={event => onChange(event.target.value)} />;
}
/** The existing command's JSON envelope. All program decisions remain with the exporter. */
interface ExportResponse {
  ok?: boolean;
  files?: RobotExportFile[];
  warnings?: string[];
  refusal?: { message: string };
  error?: string;
  disclaimer?: string;
}
interface Preview {
  target: RobotExportWindowTarget;
  vendor: string;
  request: number;
  options: Partial<IkProgramExportArgs>;
  result?: ExportResponse;
  reason?: string;
}
const sameTarget = (a: RobotExportWindowTarget | null, b: RobotExportWindowTarget) =>
  a?.pathAddress === b.pathAddress && a.robotAddress === b.robotAddress && a.session === b.session;

export function RobotProgramExportWindow({ viewer, target, onClose }: {
  viewer: RVViewer; target: RobotExportWindowTarget; onClose: () => void;
}) {
  const vendorInput = useId();
  const interfaceInput = useId();
  const [vendors, setVendors] = useState<RobotVendorInfo[]>([]);
  const [io, setIo] = useState<typeof import('../robot-program/rv-robot-io-map') | null>(null);
  const [commands, setCommands] = useState<typeof import('../../plugins/mcp-bridge/rv-mcp-robot-tools') | null>(null);
  const [vendor, setVendor] = useState('');
  const [catalogueError, setCatalogueError] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [request, setRequest] = useState(0);
  const [copyStatus, setCopyStatus] = useState<{ preview: Preview; text: string; error?: boolean } | null>(null);
  const [exportStatus, setExportStatus] = useState<{ preview: Preview; text: string; error?: boolean } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [vendorValues, setVendorValues] = useState<Record<string, OptionValues>>({});
  const [commonOptions, setCommonOptions] = useState<Partial<IkProgramExportArgs>>({});
  const interfaces = useSyncExternalStore(subscribeConnectStore, connectInterfaces);
  const options = useMemo(() => ({ ...commonOptions, ...vendorValues[vendor] }), [commonOptions, vendorValues, vendor]);
  const selectedVendor = vendors.find(choice => choice.id === vendor);
  const branding = useCustomBranding();
  const hmiVisible = useHmiVisible();
  const topInset = hmiVisible && branding?.titleBar ? TITLE_BAR_HEIGHT : 0;
  const initialGeometry = useMemo(() => {
    // Like the KPI trend window, measure the chrome in CSS pixels instead of
    // duplicating its height. Include the whole cluster when it wraps on touch screens.
    const topCluster = document.querySelector('[aria-label="Switch workspace mode"]')
      ?.closest('[data-ui-panel]')?.parentElement;
    const y = Math.max(topInset + FLOATING_TOP_MARGIN,
      clientToCSS(topCluster?.getBoundingClientRect().bottom ?? 0)) + FLOATING_TOP_MARGIN;
    const viewport = getCSSViewportSize();
    return {
      position: { x: Math.max(ACTIVITY_BAR_WIDTH + FLOATING_TOP_MARGIN, (viewport.w - 680) / 2), y },
      height: Math.max(200, viewport.h - y - BOTTOM_BAR_HEIGHT - 2 * FLOATING_TOP_MARGIN),
    };
  }, [topInset]);

  useEffect(() => {
    let alive = true;
    let unsubscribe: (() => void) | undefined;
    // Resolve both modules once per window, so a debounced refresh can dispatch
    // immediately without another browser module-loading task after its timer.
    const ready = async () => {
      if (viewer.features?.statuses?.().some(feature => feature.id === 'robot-program-export')) {
        await viewer.features.ensure('robot-program-export', 'command:ik.program.export');
      }
    };
    void ready().then(() => Promise.all([
      import('../robot-program/rv-robot-vendors'),
      import('../../plugins/mcp-bridge/rv-mcp-robot-tools'),
      import('../robot-program/rv-robot-io-map'),
    ])).then(([m, loadedCommands, ioModule]) => {
      if (!alive) return;
      const refresh = () => {
        const choices = Object.values(m.ROBOT_VENDORS);
        setVendors(choices);
        setVendor(current => choices.some(choice => choice.id === current) ? current : choices[0]?.id ?? '');
      };
      unsubscribe = m.subscribeRobotVendors(refresh);
      setCommands(loadedCommands); setIo(ioModule); refresh();
    }).catch(error => { if (alive) setCatalogueError(`Could not load robot program export: ${String(error)}`); });
    return () => { alive = false; unsubscribe?.(); };
  }, [viewer]);

  const runExport = useCallback(async (download: boolean) => {
    if (!commands) return null;
    const latest = robotExportWindowFor(viewer).getSnapshot();
    if (viewer.currentModelRoot !== target.session || !sameTarget(latest, target) || latest?.revision !== target.revision) return null;
    const path = resolveRobotExportPath(viewer, target.pathAddress);
    const pathPath = path && viewer.registry?.getPathForNode(path.node);
    if (!pathPath || !path?.robot || viewer.registry?.getAddressForNode(path.robot.node) !== target.robotAddress) {
      onClose(); return null;
    }
    commands.ensureIkCommandsRegistered();
    return commandRegistry.execute<ExportResponse>(commands.IK_PROGRAM_EXPORT_COMMAND,
      { ...options, vendor, pathPath, download }, { origin: 'ui', viewer });
  }, [commands, viewer, target, onClose, options, vendor]);

  useEffect(() => {
    if (!vendor || !commands) return;
    let alive = true;
    const current = () => {
      const latest = robotExportWindowFor(viewer).getSnapshot();
      return alive && viewer.currentModelRoot === target.session && sameTarget(latest, target) && latest?.revision === target.revision;
    };
    setCopyStatus(null);
    setExportStatus(null);
    const base = { target, vendor, request, options };
    void (async () => {
      // Reuse the same command family and result as MCP. No download for preview.
      if (!current()) return;
      const result = await runExport(false);
      if (result && current()) setPreview(result.ok ? { ...base, result: result.value } : { ...base, reason: result.reason });
    })().catch(error => {
      if (current()) setPreview({ ...base, reason: `Could not load the program preview: ${String(error)}` });
    });
    return () => { alive = false; };
  }, [viewer, target.pathAddress, target.robotAddress, target.session, target.revision, commands, vendor, request, options, interfaces, runExport]);

  // Keep the same path/vendor's last result mounted while its replacement is
  // generated, preserving the text area's scroll and selection during edits.
  const shown = preview && sameTarget(preview.target, target) && preview.vendor === vendor && preview.options === options ? preview : null;
  const busy = !catalogueError && (!shown || shown.target.revision !== target.revision || shown.request !== request);
  const result = shown?.result;
  const reason = shown?.reason ?? (result && result.ok !== true
    ? result.refusal?.message ?? result.error ?? 'The export was refused.' : undefined);
  const path = resolveRobotExportPath(viewer, target.pathAddress);
  const robotInterfaces = interfaces.filter(iface => io?.isRobotIoInterface(iface));
  const showInterface = pathUsesSignals(path, commonOptions.includeLinkedPaths === true) && robotInterfaces.length > 1;
  useEffect(() => {
    // A hidden picker cannot retain an explicit choice which no longer applies.
    if (!showInterface && commonOptions.interface !== undefined) {
      setCommonOptions(current => { const next = { ...current }; delete next.interface; return next; });
    }
  }, [showInterface, commonOptions.interface]);
  const download = async () => {
    if (!shown || busy || exporting) return;
    setExporting(true); setExportStatus(null);
    try {
      const response = await runExport(true);
      if (!response) return;
      if (!response.ok) { setExportStatus({ preview: shown, text: response.reason, error: true }); return; }
      const value = response.value;
      setExportStatus({ preview: shown, error: value.ok !== true, text: value.ok === true
        ? value.files?.length ? `Downloaded ${value.files.map(file => file.fileName).join(', ')}` : 'No program files were produced.'
        : value.refusal?.message ?? value.error ?? 'The export was refused.' });
    } catch (error) {
      setExportStatus({ preview: shown, text: `Could not export the program: ${String(error)}`, error: true });
    } finally { setExporting(false); }
  };
  const copy = async (file: RobotExportFile) => {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(file.content);
      const latest = robotExportWindowFor(viewer).getSnapshot();
      if (sameTarget(latest, target) && latest?.revision === target.revision) setCopyStatus({ preview: shown, text: `Copied ${file.fileName}` });
    } catch (error) {
      const latest = robotExportWindowFor(viewer).getSnapshot();
      if (sameTarget(latest, target) && latest?.revision === target.revision) setCopyStatus({ preview: shown, text: `Could not copy the program: ${String(error)}`, error: true });
    }
  };

  // X/Escape = `ui.panel.close {panelId:'robot-program-export', target}` (plan-2578 P4).
  return <FloatingPanel panelId="robot-program-export" title="Export program" open onClose={onClose}
    registeredWindow={{ panelId: 'robot-program-export', target: target.pathAddress, viewer }}
    role="dialog" aria-label="Export program" defaultWidth={680} defaultHeight={initialGeometry.height}
    defaultPosition={initialGeometry.position} anchorToClick={false}>
    <Box sx={{ p: 1.5, display: 'flex', flexDirection: 'column', gap: 1, overflow: 'auto', flex: 1, minHeight: 0,
      '& > *': { flexShrink: 0 },
      '& .MuiInputBase-input, & .MuiInputLabel-root, & option, & .MuiFormControlLabel-label': { fontSize: FS.body },
      '& .MuiCheckbox-root': { p: 0.5 },
      '& .MuiAlert-message': { fontSize: FS.body },
    }}>
      <Typography sx={{ fontSize: FS.body }}>{path?.robot?.node.name} / {path?.node.name}</Typography>
      <FormControl size="small" fullWidth>
        <InputLabel shrink htmlFor={vendorInput}>Vendor</InputLabel>
        <Select native notched label="Vendor" value={vendor} onChange={event => setVendor(event.target.value)}
          inputProps={{ id: vendorInput, 'aria-label': 'Robot program vendor' }} disabled={!vendors.length}>
          {vendors.map(choice => <option key={choice.id} value={choice.id}>{choice.displayName}</option>)}
        </Select>
      </FormControl>
      {selectedVendor && <Typography sx={{ fontSize: FS.body }}>{selectedVendor.description}</Typography>}
      {showInterface && <FormControl size="small" fullWidth>
        <InputLabel shrink htmlFor={interfaceInput}>I/O numbers from</InputLabel>
        <Select native notched label="I/O numbers from" value={commonOptions.interface ?? ''}
          onChange={event => setCommonOptions(current => ({ ...current, interface: event.target.value || undefined }))}
          inputProps={{ id: interfaceInput, 'aria-label': 'I/O numbers from' }}>
          <option value="">Automatic</option>
          {robotInterfaces.map(iface => <option key={iface.id} value={iface.id}>{iface.id} ({iface.type})</option>)}
          {commonOptions.interface && !robotInterfaces.some(iface => iface.id === commonOptions.interface)
            && <option value={commonOptions.interface}>{commonOptions.interface} (not configured)</option>}
        </Select>
      </FormControl>}
      <FormControlLabel label="Axis-based joint moves" control={<Checkbox size="small" checked={commonOptions.axisBased !== false}
        onChange={event => setCommonOptions(current => ({ ...current, axisBased: event.target.checked }))} />} />
      <FormControlLabel label="Include linked paths" control={<Checkbox size="small" checked={commonOptions.includeLinkedPaths === true}
        onChange={event => setCommonOptions(current => ({ ...current, includeLinkedPaths: event.target.checked }))} />} />
      {selectedVendor?.options?.map(option => <VendorOption key={`${vendor}:${option.key}`} option={option}
        value={vendorValues[vendor]?.[option.key] ?? option.default}
        onChange={value => setVendorValues(current => ({ ...current, [vendor]: { ...current[vendor], [option.key]: value } }))} />)}
      <Typography sx={{ fontSize: FS.body }}>Runs locally in the browser. No cloud service is used.</Typography>
      <Box sx={{ display: 'flex', gap: 1 }}>
        <Button size="small" variant="outlined" disabled={!vendor || busy || exporting} onClick={() => setRequest(n => n + 1)}>Refresh preview</Button>
        <Button size="small" variant="outlined" disabled={busy || exporting || result?.ok !== true}
          onClick={() => { void download(); }}>{exporting ? 'Exporting…' : 'Export'}</Button>
      </Box>
      {busy && !shown && <Typography role="status" sx={{ fontSize: FS.body }}>Generating preview…</Typography>}
      {catalogueError && <Alert severity="error">{catalogueError}</Alert>}
      {reason && <Alert severity="error" aria-label="Program preview">{reason}</Alert>}
      {result?.warnings?.map((warning, index) => <Alert key={`${index}:${warning}`} severity="warning">{warning}</Alert>)}
      {result?.disclaimer && <Alert severity="info">{result.disclaimer}</Alert>}
      {result?.ok === true && result.files?.map(file => <Box key={file.fileName}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, mb: 0.5 }}>
          <Typography sx={{ fontSize: FS.body }}>{file.fileName}</Typography>
          <Button size="small" variant="outlined" aria-label={`Copy ${file.fileName}`} onClick={() => { void copy(file); }}>Copy</Button>
        </Box>
        <TextField fullWidth multiline minRows={8} value={file.content}
          slotProps={{ input: { readOnly: true }, htmlInput: { 'aria-label': `Program preview: ${file.fileName}` } }}
          sx={{ '& textarea': CODE_SX }} />
      </Box>)}
      {result?.ok === true && !result.files?.length && <Typography role="status">No program files were produced.</Typography>}
      {shown && copyStatus?.preview === shown && <Alert severity={copyStatus.error ? 'error' : 'success'} role="status">{copyStatus.text}</Alert>}
      {shown && exportStatus?.preview === shown && <Alert severity={exportStatus.error ? 'error' : 'success'} role="status">{exportStatus.text}</Alert>}
    </Box>
  </FloatingPanel>;
}

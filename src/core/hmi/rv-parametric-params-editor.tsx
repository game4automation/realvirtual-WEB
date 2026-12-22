// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useRef } from 'react';
import type { ReactNode } from 'react';
import { Box, Button, IconButton, Tooltip, Typography } from '@mui/material';
import { BooleanEditor, EnumEditor } from './rv-field-editors';
import { DragScrubLabel, ValidatedNumberEditor, scrubPerPixel, type NumberScrubApi } from './rv-validated-number-editor';
import { DetailsDisclosure, InspectorSubheader } from './rv-inspector-blocks';
import { InspectorRow } from './rv-inspector-row';
import { ACCENT, FS, ICON_SIZE, INK_LOW } from './shared-sx';
import type { ParamDef, ParamValue } from '../engine/rv-parametric-component';
import type { ParametricEditState } from '../editor/rv-parametric-edit-store';

/** Group of a parameter that names none; its heading is omitted when it is the only group. */
const DEFAULT_GROUP = 'General';
const RESET_HIT = 20;

/** The deviation dot in the row's gutter; a click resets the parameter to its default. */
function ResetDot({ label, hint, disabled, onReset }: { label: string; hint: string; disabled?: boolean; onReset: () => void }) {
  return <Tooltip title={hint} placement="left">
    <span>
      <IconButton size="small" disabled={disabled} aria-label={`Reset ${label}`} onClick={onReset}
        sx={{ width: RESET_HIT, height: RESET_HIT, p: 0, color: ACCENT }}>
        <Box sx={{ width: ICON_SIZE.dot, height: ICON_SIZE.dot, borderRadius: '50%', bgcolor: 'currentColor' }} />
      </IconButton>
    </span>
  </Tooltip>;
}

/** One parameter on one inspector row: `[reset dot] label [editor]`. The label of a number scrubs its value. */
export function ParametricParamRow({ def, value, sceneValue, disabled, pending, busy, onEdit, onDraft, onCancel }: {
  def: ParamDef; value: ParamValue; sceneValue?: unknown; disabled?: boolean; pending?: boolean; busy?: boolean;
  onEdit: (value: ParamValue) => void; onDraft?: (value: ParamValue) => void; onCancel?: () => void;
}) {
  const label = def.Label || def.Name;
  const aria = `${label}${def.Unit ? ` (${def.Unit})` : ''}, range ${def.Min ?? 'unbounded'} to ${def.Max ?? 'unbounded'}`;
  const changed = value !== def.Default;
  const numeric = def.Type === 'number' || def.Type === 'int';
  const step = def.Type === 'int' ? Math.max(1, def.Step ?? 1) : def.Step;
  const scrub = useRef<NumberScrubApi | null>(null);
  const resetHint = `Changed, click to reset to ${String(def.Default)}${def.Unit ? ` ${def.Unit}` : ''}`;
  return <Box data-state={pending ? 'pending' : busy ? 'busy' : changed ? 'changed' : 'default'}>
    <InspectorRow fullWidthField py={0.25}
      label={numeric ? <DragScrubLabel api={scrub} perPixel={scrubPerPixel(def.Min, def.Max, step)} disabled={disabled}>{label}</DragScrubLabel> : label}
      labelTitle={[def.Description ? `${label}: ${def.Description}` : label, numeric && !disabled ? 'Drag to change (Shift: fine)' : ''].filter(Boolean).join('. ')}
      alignField={numeric ? 'stretch' : 'end'}
      dot={changed ? <ResetDot label={label} hint={resetHint} disabled={disabled} onReset={() => onEdit(def.Default)} /> : undefined}>
      {def.Type === 'bool' ? <BooleanEditor value={value === true} disabled={disabled} ariaLabel={aria} onChange={onEdit} />
        : def.Type === 'enum' ? <EnumEditor value={String(value)} options={(def.Enum ?? []).map(String)} disabled={disabled} ariaLabel={aria}
          onChange={v => onEdit((def.Enum ?? []).find(e => String(e) === v) ?? v)} />
        : <ValidatedNumberEditor scrubRef={scrub} value={Number(value)} min={def.Min} max={def.Max} step={step} sliderStep={def.SliderStep}
          defaultValue={Number(def.Default)} unit={def.Unit} disabled={disabled} ariaLabel={aria} onChange={onEdit} onDraft={onDraft} onCancel={onCancel} />}
    </InspectorRow>
    <Typography aria-live="polite" sx={{ px: 1, fontSize: FS.label, color: INK_LOW }}>
      {pending ? `Waiting for simulation to stop. Requested: ${value}; scene: ${String(sceneValue ?? value)}` : ''}
    </Typography>
  </Box>;
}

export function ParametricParamsEditor({ defs, values, state, disabled, onEdit, onDraft, onCancel, details, compact, onStopApply }: {
  compact?: boolean;
  defs: readonly ParamDef[]; values: Record<string, ParamValue>; state?: ParametricEditState | null; disabled?: boolean;
  onEdit: (patch: Record<string, ParamValue>) => void; details?: ReactNode; onDraft?: (patch: Record<string, ParamValue>) => void; onCancel?: () => void; onStopApply?: () => void;
}) {
  const isPending = (def: ParamDef) => !!state?.pending && !state.error
    && (state.draft[def.Name] ?? def.Default) !== (state.sceneValues[def.Name] ?? def.Default);
  const stopApply = defs.some(isPending) && onStopApply
    ? <Button size="small" disabled={disabled} onClick={onStopApply}>Stop &amp; apply</Button> : null;
  const rows = (params: readonly ParamDef[]) => params.map(def => <ParametricParamRow key={def.Name} def={def}
    value={((state?.busy || state?.pending || state?.previewing) ? state.draft[def.Name] : values[def.Name]) as ParamValue ?? def.Default}
    sceneValue={state?.sceneValues[def.Name] ?? def.Default} pending={isPending(def)} busy={state?.busy || state?.previewBusy} disabled={disabled}
    onEdit={v => onEdit({ [def.Name]: v })} onDraft={onDraft ? v => onDraft({ [def.Name]: v }) : undefined} onCancel={onCancel} />);
  const groups = [...new Set(defs.filter(d => !d.Advanced).map(d => d.Group ?? DEFAULT_GROUP))];
  // A lone default group needs no heading: it would only repeat the section title.
  const showHeadings = groups.length > 1 || (groups.length === 1 && groups[0] !== DEFAULT_GROUP);
  const advanced = defs.filter(d => d.Advanced);
  if (compact) return <Box>{rows(defs)}
    {stopApply}
    {state?.error && <Typography role="alert" sx={{ color: 'error.main', px: 1 }}>{state.error}</Typography>}
  </Box>;
  return <Box>
    {groups.map(group => <Box key={group}>
      {showHeadings && <InspectorSubheader>{group}</InspectorSubheader>}
      {rows(defs.filter(d => !d.Advanced && (d.Group ?? DEFAULT_GROUP) === group))}</Box>)}
    {(advanced.length > 0 || details) && <DetailsDisclosure title="Advanced">{rows(advanced)}{details}</DetailsDisclosure>}
    {stopApply}
    {state?.error && <Typography role="alert" sx={{ color: 'error.main', px: 1 }}>{state.error}</Typography>}
  </Box>;
}

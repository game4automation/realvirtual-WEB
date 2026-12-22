// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * IKTargetQuickEdit — Content for the IK pathpoint context popover.
 *
 * Pure content (no positioning, no own header): ToolbarPopover anchors it at
 * the Edit parameters button and supplies the shared glass and close button. Reads/edits the
 * active IKTarget via ikEditStore (fed by IKTargetEditPlugin). The status row
 * shows reachability and the IK-configuration stepper (elbow/shoulder/wrist
 * branch selection — the choice is written back to the target's AxisPos).
 * Self-registers under id 'ik-target'.
 */

import { isReleased } from '../rv-release-gate';
import { useState, useSyncExternalStore } from 'react';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { ikPointBindingStatus, ikPointBindingVersion, subscribeIKPointBinding } from '../engine/rv-ik-point-binding';
import { commandRegistry } from './rv-command-registry';
import { Box, Button, Typography, IconButton, Tooltip, Divider } from '@mui/material';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import { ikEditStore, type IKEditValues, type IKEditFeedback, type PoseField } from './ik-edit-store';
import { EnumEditor, NumberEditor, BooleanEditor } from './rv-field-editors';
import { popoverContentRegistry } from './popover-store';
import { CHIP_HOVER, DIVIDER, ERROR, FIELD_BG, FIELD_BORDER, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, NUMERIC_SX, SUCCESS } from './shared-sx';

const INTERP = ['PointToPoint', 'PointToPointUnsynced', 'Linear'];

export function STBindingRow({ path }: { path: string }) {
  const viewer = useOptionalViewer();
  useSyncExternalStore(subscribeIKPointBinding, ikPointBindingVersion);
  const [error, setError] = useState('');
  const registry = viewer?.registry, node = registry?.getNode(path);
  const status = registry && node && isReleased('robot.pointBinding') ? ikPointBindingStatus(registry, node) : null;
  if (!status || !viewer || !node) return null;
  const tooltip = `${status.group ? `MotionGroup: ${status.group}. ` : ''}${status.diagnostic ?? 'Bound.'} `
    + 'Moving a work object or another ancestor does not re-solve the stored joint angles yet.';
  return <Tooltip title={tooltip}>
    <Box>
      <Button size="small" aria-label={`Open ST binding: ${status.variable || '(empty)'}`}
        sx={{ fontSize: FS.label, color: INK_MID, textTransform: 'none', textAlign: 'left', display: 'block' }}
        onClick={async () => {
          const result = await commandRegistry.execute('ik.target.openStBinding', { target: registry!.getAddressForNode(node) }, { viewer, origin: 'ui' });
          setError(result.ok ? '' : result.reason);
        }}>ST: {status.variable || '(empty)'} · {status.diagnostic ?? 'bound'}</Button>
      {error && <Typography role="alert" sx={{ fontSize: FS.label, color: ERROR }}>{error}</Typography>}
    </Box>
  </Tooltip>;
}

function EditError({ error }: { error?: string }) {
  return error ? <Typography role="alert" sx={{ fontSize: FS.label, color: ERROR }}>{error}</Typography> : null;
}

function Row({ label, children, error }: { label: string; children: React.ReactNode; error?: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
      <Typography sx={{ fontSize: FS.label, color: INK_LOW, minWidth: 78 }}>{label}</Typography>
      <Box sx={{ flex: 1 }}>{children}<EditError error={error} /></Box>
    </Box>
  );
}

function ActionBtn({ label, color, disabled, onClick }: { label: string; color?: string; disabled: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      disabled={disabled}
      onClick={onClick}
      sx={{
        fontSize: FS.label, px: 0.75, py: 0.5, borderRadius: 0.5, textAlign: 'center', flex: 1,
        minWidth: 0, textTransform: 'none',
        bgcolor: FIELD_BG, border: 1, borderColor: FIELD_BORDER,
        color: color ?? INK_HIGH, whiteSpace: 'nowrap', userSelect: 'none',
        '&:hover': { bgcolor: CHIP_HOVER },
        '&.Mui-disabled': { color: INK_LOW },
      }}
    >{label}</Button>
  );
}

/** Reachability dot + IK-configuration stepper (◀ 2/6 ▶). Hovering a chevron
 *  shows the neighbor configuration as a ghost; clicking applies it. */
function StatusRow({ reachable, replay, count, index, disabled, onCycle, onPreview }: {
  reachable: boolean; count: number; index: number; disabled: boolean;
  replay: boolean;
  onCycle: (dir: 1 | -1) => void; onPreview: (dir: 1 | -1 | null) => void;
}) {
  const col = replay ? INK_LOW : reachable ? SUCCESS : ERROR;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.75 }}>
      <Box sx={{ width: ICON_SIZE.dot, height: ICON_SIZE.dot, borderRadius: '50%', bgcolor: col, flexShrink: 0 }} />
      <Typography sx={{ fontSize: FS.label, color: INK_LOW, flex: 1 }}>
        {replay ? 'not verified' : reachable ? 'reachable' : 'not reachable'}
      </Typography>
      {!isReleased('robot.pointToolbar') && count > 0 && (
        <Tooltip title="IK configuration (shoulder/elbow/wrist)" placement="top">
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25 }}>
            <IconButton
              size="small" disabled={disabled || count < 2}
              aria-label="Previous IK configuration"
              onClick={() => onCycle(-1)}
              onPointerEnter={() => { if (!disabled) onPreview(-1); }}
              onPointerLeave={() => { if (!disabled) onPreview(null); }}
              sx={{ p: 0.1, color: INK_MID }}
            >
              <ChevronLeftIcon sx={{ fontSize: ICON_SIZE.md }} />
            </IconButton>
            <Typography sx={{ fontSize: FS.label, ...NUMERIC_SX, color: INK_HIGH, minWidth: 28, textAlign: 'center' }}>
              {index >= 0 ? index + 1 : '–'}/{count}
            </Typography>
            <IconButton
              size="small" disabled={disabled || count < 2}
              aria-label="Next IK configuration"
              onClick={() => onCycle(1)}
              onPointerEnter={() => { if (!disabled) onPreview(1); }}
              onPointerLeave={() => { if (!disabled) onPreview(null); }}
              sx={{ p: 0.1, color: INK_MID }}
            >
              <ChevronRightIcon sx={{ fontSize: ICON_SIZE.md }} />
            </IconButton>
          </Box>
        </Tooltip>
      )}
    </Box>
  );
}

/** Three compact number fields (world pose components). */
function TripleRow({ label, values, disabled, fields, feedback, onChange }: {
  label: string; values: [number, number, number]; disabled: boolean;
  fields: readonly PoseField[]; feedback?: IKEditFeedback;
  onChange: (i: 0 | 1 | 2, v: number) => void;
}) {
  return (
    <Row label={label}>
      <Box sx={{ display: 'flex', gap: 0.5 }}>
        {([0, 1, 2] as const).map((i) => (
          <Box key={i} sx={{ flex: 1, minWidth: 0 }}>
            <NumberEditor value={values[i]} disabled={disabled} resetKey={feedback?.[fields[i]]?.revision ?? 0} liveCommit={false}
              ariaLabel={`${label} ${(['X', 'Y', 'Z'] as const)[i]}`} onChange={(v) => onChange(i, v)} />
            <EditError error={feedback?.[fields[i]]?.error} />
          </Box>
        ))}
      </Box>
    </Row>
  );
}

export function PointFieldBlock({ fields, disabled }: { fields: import('../engine/rv-robot-tools-types').PointEditField[]; disabled: boolean }) {
  const viewer = useOptionalViewer();
  const [error, setError] = useState('');
  const commit = async (field: Exclude<typeof fields[number], { kind: 'readonly' }>, value: string | number | boolean) => {
    if (!viewer || disabled) return;
    const result = await commandRegistry.execute(field.command.id, { ...field.command.args, [field.command.valueArg]: value }, { viewer, origin: 'ui' });
    setError(result.ok ? '' : result.reason);
  };
  return <>{fields.map(field => <Row key={field.id} label={field.kind === 'number' && field.unit ? `${field.label} (${field.unit})` : field.label}>
    {field.kind === 'readonly' ? <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{field.value}</Typography>
      : field.kind === 'number' ? <NumberEditor value={field.value} disabled={disabled} liveCommit={false} ariaLabel={field.label}
        onChange={value => { if ((field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max)) void commit(field, value); else setError('Value is outside the allowed range'); }} />
        : field.kind === 'toggle' ? <BooleanEditor value={field.value} disabled={disabled} ariaLabel={field.label} onChange={value => { void commit(field, value); }} />
        : <EnumEditor value={field.value} options={field.options} disabled={disabled} ariaLabel={field.label} onChange={value => { void commit(field, value); }} />}
  </Row>)}<EditError error={error} /></>;
}

function IKTargetQuickEdit() {
  const active = useSyncExternalStore(ikEditStore.subscribe, ikEditStore.getSnapshot);
  if (!active) return null;
  const ctl = ikEditStore.getController();
  if (!ctl) return null;
  const disabled = !!active.blockedReason;
  const set = <K extends keyof IKEditValues>(k: K, v: IKEditValues[K]) => { if (!disabled) ctl.setProp(k, v); };
  const isLinear = active.interpolation === 'Linear';
  // plan-2552 J1c: a busy robot's point is editable (status via busyKind/previewReason below); the
  // field helpers and edit feedback come from plan-2562.
  const feedback = active.editFeedback;
  const number = (label: string, field: 'speedToTarget' | 'linearSpeed' | 'linearAccel' | 'blendRadius' | 'waitForSeconds') =>
    <Row label={label} error={feedback?.[field]?.error}><NumberEditor value={active[field]} disabled={disabled}
      resetKey={feedback?.[field]?.revision ?? 0} liveCommit={false} ariaLabel={label} onChange={v => set(field, v)} /></Row>;
  const boolean = (label: string, field: 'enableBlending' | 'pickAndPlace') =>
    <Row label={label} error={feedback?.[field]?.error}><BooleanEditor value={active[field]} disabled={disabled}
      ariaLabel={label} onChange={v => set(field, v)} /></Row>;

  const poseField = (axis: 'x' | 'y' | 'z' | 'rx' | 'ry' | 'rz', v: number) => { if (!disabled) ctl.setPose(axis, v); };

  return (
    <Box key={active.path} sx={{ width: 244 }}>
      {(active.blockedReason || active.busyKind) && <Typography role="status" title={active.blockedReason ?? active.previewReason} sx={{ fontSize: FS.label, color: INK_MID, mb: 1 }}>
        {active.blockedReason ?? `Preview - the robot keeps running${active.busyKind !== 'group' && active.previewReason ? `. ${active.previewReason}` : ''}`}
      </Typography>}
      {/* The "takes effect at the next PLC move" hint only applies to an editable point; next to a
          refusal (read-only document, unusable rail) it would contradict the blocked state. */}
      {!active.blockedReason && active.busyKind === 'group' && active.previewReason && <Typography sx={{ fontSize: FS.label, color: INK_MID, mb: 1 }}>
        {active.previewReason}
      </Typography>}
      <StatusRow
        reachable={active.reachable}
        replay={active.previewState === 'replay' || active.kind === 'adapter' && active.previewState === 'unavailable'}
        count={active.solutionCount}
        index={active.solutionIndex}
        disabled={disabled}
        onCycle={(dir) => ctl.cycleSolution(dir)}
        onPreview={(dir) => ctl.previewSolution(dir)}
      />
      <EditError error={feedback?.configuration?.error} />
      {active.kind !== 'adapter' && <STBindingRow key={active.path} path={active.path} />}

      <TripleRow
        label="Pos (mm)" values={active.poseMm} disabled={disabled} fields={['x', 'y', 'z']} feedback={feedback}
        onChange={(i, v) => poseField((['x', 'y', 'z'] as const)[i], v)}
      />
      <TripleRow
        label="Rot (°)" values={active.poseDeg} disabled={disabled} fields={['rx', 'ry', 'rz']} feedback={feedback}
        onChange={(i, v) => poseField((['rx', 'ry', 'rz'] as const)[i], v)}
      />
      <Row label="Align" error={feedback?.align?.error}>
        <Box sx={{ display: 'flex', gap: 0.5 }}>
          <ActionBtn label="Down" disabled={disabled} onClick={() => ctl.align('down')} />
          <ActionBtn label="World" disabled={disabled} onClick={() => ctl.align('world')} />
        </Box>
      </Row>
      <Divider sx={{ borderColor: DIVIDER, my: 0.75 }} />

      {active.kind === 'adapter' ? <PointFieldBlock fields={active.fields ?? []} disabled={disabled} /> : <>
      <Row label="Interpolation" error={feedback?.interpolation?.error}><EnumEditor value={active.interpolation} options={INTERP} disabled={disabled} ariaLabel="Interpolation" onChange={(v) => set('interpolation', v)} /></Row>
      {number('Speed', 'speedToTarget')}
      {isLinear && number('Lin. Speed', 'linearSpeed')}
      {isLinear && number('Lin. Accel', 'linearAccel')}
      {boolean('Blending', 'enableBlending')}
      {active.enableBlending && number('Blend R.', 'blendRadius')}
      {number('Wait (s)', 'waitForSeconds')}
      {boolean('Pick&Place', 'pickAndPlace')}

      {!isReleased('robot.pointToolbar') && <>
        <Divider sx={{ borderColor: DIVIDER, my: 0.75 }} />
        <Box sx={{ display: 'flex', gap: 0.5 }}>
          <ActionBtn label="+ before" disabled={disabled} onClick={() => ctl.addPoint('before')} />
          <ActionBtn label="+ after" disabled={disabled} onClick={() => ctl.addPoint('after')} />
          <ActionBtn label="Delete" color={ERROR} disabled={disabled} onClick={() => ctl.deleteTarget()} />
        </Box>
      </>}
      </>}
    </Box>
  );
}

// Self-register as the 'ik-target' popover content.
popoverContentRegistry.register('ik-target', IKTargetQuickEdit);

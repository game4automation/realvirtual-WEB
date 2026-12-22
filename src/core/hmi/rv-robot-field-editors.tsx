// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { normalizeRefTypes } from '../engine/rv-ref-types';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { Vector3Editor } from './rv-field-editors';
import { NumberTupleEditor } from './rv-number-tuple-editor';
import { InspectorRow } from './rv-inspector-row';
import { getActiveEditTarget, getEditTargetVersion, subscribeEditTarget } from './rv-edit-target';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { LazyReferencePickerRow } from './LazyReferencePickerRow';
import { getFieldDescriptor, getRawOdtDef, loadSchemaFromSpec } from '../engine/rv-component-registry';
import { referenceTargetOf, type ReferenceTarget } from './rv-reference-field';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { getFieldUnit } from './rv-inspector-helpers';
import { ERROR, FS } from './shared-sx';
import type { FieldEditResult } from './rv-field-renderer-registry';
import { registerWorkObjectHomeWriteRule, workObjectHomeRefusal } from './rv-workobject-home-rule';
import { currentWorkObjectHome, subscribeWorkObjectPose, workObjectPoseInputRefusal } from '../engine/rv-ik-path-workobject';
import type { RVIKPath } from '../engine/rv-ik-path';
import { commandRegistry } from './rv-command-registry';
import { subscribeRunLease } from './rv-run-lease';

function UseCurrentWorkObjectPose({ viewer, nodePath, disabled, onError }: {
  viewer: FieldRendererProps['viewer']; nodePath: string; disabled: boolean; onError(reason: string | null): void;
}) {
  const [hint, setHint] = useState<string | null>('The IKPath inputs are unavailable.');
  const registry = viewer?.registry, node = registry?.getNode(nodePath);
  const path = node && registry?.componentOn<RVIKPath>(node, 'IKPath');
  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (!active) return;
      let reason = disabled ? 'The WorkObject home is read-only.'
        : path ? workObjectPoseInputRefusal(path) : 'The IKPath inputs are unavailable.';
      if (!reason) {
        const address = path && registry?.getAddressForNode(path.node);
        // Neutral arguments query command gates; the current pose is sampled only on click.
        const enabled = address && viewer ? commandRegistry.enabled('ikPath.setWorkObjectHome',
          { path: address, pos: [0, 0, 0], rot: [0, 0, 0] }, viewer) : null;
        reason = enabled === true ? null : enabled?.reason ?? 'The IKPath address is unavailable.';
      }
      setHint(reason);
    };
    const offs = [commandRegistry.subscribe(refresh), subscribeEditTarget(refresh),
      subscribeViewLockPolicy(refresh), subscribeRunLease(refresh)];
    if (path) offs.push(subscribeWorkObjectPose(path, refresh));
    void commandRegistry.preload(['ikPath.setWorkObjectHome']).then(refresh);
    refresh();
    return () => { active = false; offs.forEach(off => off()); };
  }, [path, registry, viewer, disabled]);
  const takePose = async () => {
    if (disabled || !viewer || !path) return;
    const current = currentWorkObjectHome(path), currentAddress = registry?.getAddressForNode(path.node);
    if (!current.ok || !currentAddress) { onError(current.ok ? 'The IKPath address is unavailable.' : current.reason); return; }
    onError(null);
    const result = await commandRegistry.execute('ikPath.setWorkObjectHome',
      { path: currentAddress, pos: current.pos, rot: current.rot }, { origin: 'ui', viewer });
    if (!result.ok) onError(result.reason);
  };
  return <Box>
    <span title={hint ?? 'Store the current WorkObject pose relative to this IKPath.'}>
      <Button size="small" disabled={!!hint} onClick={() => { void takePose(); }}>Use current pose</Button>
    </span>
    {hint && <Typography sx={{ fontSize: FS.micro }}>{hint}</Typography>}
  </Box>;
}

function useFieldCommit(onEdit: FieldRendererProps['onEdit']) {
  const [error, setError] = useState<string | null>(null);
  const commit = async (next: unknown) => {
    if (!onEdit || !getActiveEditTarget().available || getViewLockPolicy().readOnlyInspector) return;
    setError(null);
    try {
      const result = await onEdit(next, true) as FieldEditResult;
      if (result === false || result && typeof result === 'object' && !result.ok) {
        setError(result && typeof result === 'object' ? result.reason ?? 'The field edit was refused' : 'The field edit was refused'); return;
      }
      if (result && typeof result === 'object') await result.done;
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
  };
  return { error, setError, commit };
}

function FieldRefusal({ reason }: { reason: string | null }) {
  return reason ? <InspectorRow label=""><Typography role="alert" sx={{ fontSize: FS.micro, color: ERROR }}>{reason}</Typography></InspectorRow> : null;
}

/** Component presentation only: all persistence goes back through the inspector row. */
export function RobotReferenceField({ value, fieldName, componentType, nodePath, viewer, onEdit }: FieldRendererProps) {
  const base = componentType.replace(/_\d+$/, '');
  const descriptor = getFieldDescriptor(base, fieldName);
  const array = descriptor?.type === 'componentRefArray';
  const target: ReferenceTarget | null = array && normalizeRefTypes(descriptor?.refType).length
    ? { kind: 'component', componentType: descriptor!.refType! } : referenceTargetOf(base, fieldName);
  if (!target) return null;
  return <><LazyReferencePickerRow fieldName={fieldName} componentType={componentType} value={value} target={target} array={array} ordered={array} numberResolved={base === 'IKPath' && fieldName === 'Path'}
    nodePath={nodePath} viewer={viewer} disabled={!onEdit || !getActiveEditTarget().available || getViewLockPolicy().readOnlyInspector === true}
    emptyLabel={base === 'IKPath' && fieldName === 'RobotIK' ? '(parent robot)' : undefined}
    onEdit={next => onEdit?.(next, true)} /></>;
}

/** Six-axis replay and a three-coordinate offset use the same field-neutral numeric tuple. */
export function RobotNumericField({ value, fieldName, nodePath, viewer, componentType, onEdit }: FieldRendererProps) {
  const { error, setError, commit } = useFieldCommit(onEdit);
  const offset = getFieldDescriptor(componentType.replace(/_\d+$/, ''), fieldName)?.type === 'vector3';
  const v = value as { x?: unknown; y?: unknown; z?: unknown } | null;
  const registry = viewer?.registry, node = registry?.getNode(nodePath);
  const robots = offset || !node ? [] : registry?.getAll<RVRobotIK>('RobotIK').map(r => r.instance)
    .filter(robot => robot.getPaths().some(path => path.targets.some(target => target.node === node))) ?? [];
  const drives = robots[0]?.getAxisDrives() ?? [];
  const positions = offset ? [v?.x ?? 0, v?.y ?? 0, v?.z ?? 0] : Array.isArray(value) ? value : [];
  const count = offset ? 3 : Math.max(positions.length, drives.length || 6);
  // Empty tuples are presented without creating document defaults; the first explicit
  // coordinate edit starts a tuple at zero, like the shared vector editor.
  const tuple = positions.length ? positions : Array(count).fill(0) as number[];
  const unit = getRawOdtDef(componentType.replace(/_\d+$/, ''))?.properties?.[fieldName]?.unit;
  const labels = Array.from({ length: count }, (_, i) => `${fieldName}.${offset ? ['x', 'y', 'z'][i] : i + 1}`);
  const units = labels.map((_, i) => offset ? unit : drives[i]?.isRotary === false ? 'mm' : '°');
  const disabled = !onEdit || !getActiveEditTarget().available || getViewLockPolicy().readOnlyInspector === true;
  return <>
    <NumberTupleEditor value={tuple} labels={labels} units={units} disabled={disabled} onError={setError}
      onChange={next => { void commit(offset ? { x: next[0], y: next[1], z: next[2] } : next); }} />
    <FieldRefusal reason={error} />
  </>;
}

/** Opt-in row unit: existing vectors retain their compact, unit-free axis cells. */
export function WorkObjectHomeEditor({ value, fieldName, onEdit, viewer, nodePath }: FieldRendererProps) {
  useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const policy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  const descriptor = getFieldDescriptor('IKPath', fieldName) ?? loadSchemaFromSpec('IKPath')[fieldName];
  const { error, setError, commit } = useFieldCommit(onEdit);
  const node = viewer?.registry?.getNode(nodePath);
  const refusal = node && viewer?.registry ? workObjectHomeRefusal({ node, registry: viewer.registry }) : undefined;
  return <>
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
      <Box sx={{ flex: 1, minWidth: 0, '& .MuiTextField-root': { flex: 1, minWidth: 0 },
        '& input': { minWidth: 0 } }}>
        <Vector3Editor value={value as { x: number; y: number; z: number }} ariaLabel={fieldName}
          min={descriptor.min} max={descriptor.max} step={descriptor.step} onError={setError}
          disabled={!!refusal || !onEdit || !getActiveEditTarget().available || policy.readOnlyInspector === true}
          onChange={next => { void commit(next); }} />
      </Box>
      <Typography component="span" sx={{ fontSize: FS.micro, flexShrink: 0 }}>{getFieldUnit('IKPath', fieldName)}</Typography>
    </Box>
    <Typography sx={{ fontSize: FS.micro }}>Relative to this IKPath.</Typography>
    {fieldName === 'WorkObjectHomePos' && <UseCurrentWorkObjectPose viewer={viewer} nodePath={nodePath}
      disabled={!!refusal || !onEdit || !getActiveEditTarget().available || policy.readOnlyInspector === true} onError={setError} />}
    <FieldRefusal reason={refusal ?? error} />
  </>;
}

export function registerWorkObjectHomeEditors(): void {
  registerWorkObjectHomeWriteRule();
  for (const fieldName of ['WorkObjectHomePos', 'WorkObjectHomeRot']) {
    fieldRendererRegistry.register({ componentType: 'IKPath', fieldName, component: WorkObjectHomeEditor, layout: 'value' });
  }
}

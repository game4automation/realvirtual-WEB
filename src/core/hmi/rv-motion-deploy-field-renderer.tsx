// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { Box, Typography } from '@mui/material';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { getFieldDescriptor } from '../engine/rv-component-registry';
import { FieldRow } from './rv-field-row';
import { LazyReferencePickerRow } from './LazyReferencePickerRow';
import { pickableReferenceFields } from './rv-reference-field';
import { BooleanEditor, EnumEditor, NumberEditor } from './rv-field-editors';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { getFieldUnit } from './rv-inspector-helpers';
import { FS, INK_LOW, WARN } from './shared-sx';

export interface MotionDeployFieldRendererProps extends FieldRendererProps {
  /** Supplied by the owning feature: an accepted edit is waiting for the next PLC deploy. */
  pendingRedeploy: boolean;
}

/**
 * Value-only renderer for motion fields copied at PLC deploy (plan-2379,
 * inspector-editors 6): the shared schema-selected boolean, enum or number editor plus the lifecycle note,
 * shown before and after the edit. The standard FieldRow owns reset, refusals
 * and read-only gates; the editor validates schema bounds before committing.
 */
export function MotionDeployFieldRenderer({ value, fieldName, componentType, onEdit, pendingRedeploy, data }: MotionDeployFieldRendererProps) {
  const readOnly = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy).readOnlyInspector;
  const base = componentType.replace(/_\d+$/, '');
  const descriptor = getFieldDescriptor(base, fieldName);
  const options = descriptor?.type === 'enum' && descriptor.enumMap ? Object.keys(descriptor.enumMap) : undefined;
  const editable = !!onEdit && !readOnly;
  const current = value ?? descriptor?.default;
  const commit = (next: unknown) => { if (editable && next !== value) onEdit!(next); };
  return <Box>
    {descriptor?.type === 'boolean'
      ? <BooleanEditor value={current as boolean} disabled={!editable} ariaLabel={fieldName} onChange={commit} />
      : options
      ? <EnumEditor value={String(current)} options={options.includes(String(current)) ? options : [String(current), ...options]}
        disabled={!editable} ariaLabel={fieldName} onChange={commit} />
      : <NumberEditor value={current as number} unit={getFieldUnit(base, fieldName, data)} min={descriptor?.min} max={descriptor?.max}
        step={descriptor?.step} integer={descriptor?.integer} disabled={!editable} ariaLabel={fieldName} onChange={commit} />}
    <MotionDeployNote pendingRedeploy={pendingRedeploy} />
  </Box>;
}

export function MotionDeployNote({ pendingRedeploy, groupName }: { pendingRedeploy: boolean; groupName?: string }) {
  return <>
    <Typography sx={{ fontSize: FS.micro, color: INK_LOW }}>{groupName === undefined ? 'Takes effect on the next PLC deploy.' : `Takes effect on the next PLC deploy (MotionGroup ${groupName})`}</Typography>
    {pendingRedeploy && <Typography role="status" data-testid="motion-deploy-pending" sx={{ fontSize: FS.micro, color: WARN }}>
      Pending PLC deploy.
    </Typography>}
  </>;
}

/**
 * Full-row renderer for a deploy-copied reference (`MotionGroup.Kinematics`):
 * the standard reference picker in the editor (the read-only reference row
 * elsewhere), followed by the same deploy note and pending mark as the value
 * fields (inspector-editors 6, 10).
 */
export function MotionDeployReferenceRenderer({ value, fieldName, componentType, nodePath, viewer, signalStore, onEdit, pendingRedeploy }: MotionDeployFieldRendererProps) {
  const readOnly = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy).readOnlyInspector;
  const base = componentType.replace(/_\d+$/, '');
  const pickable = pickableReferenceFields(base).find(f => f.field === fieldName);
  return <Box data-testid={`motion-deploy-ref-${fieldName}`}>
    {pickable
      // The standard reference row in every mode and also read-only (inspector-editors 10): never the legacy link chip.
      ? <LazyReferencePickerRow fieldName={fieldName} componentType={componentType} value={value ?? null} target={pickable.target} viewer={viewer} nodePath={nodePath}
        onEdit={onEdit ?? (() => undefined)} disabled={!onEdit || readOnly} />
      : <FieldRow fieldName={fieldName} value={value ?? null} status="consumed" isOverridden={false} onEdit={() => {}} onReset={() => {}}
        viewer={viewer} signalStore={signalStore} descriptor={getFieldDescriptor(base, fieldName)} nodePath={nodePath} componentType={componentType} resetDisabled />}
    <Box sx={{ pl: 1 }}><MotionDeployNote pendingRedeploy={pendingRedeploy} /></Box>
  </Box>;
}

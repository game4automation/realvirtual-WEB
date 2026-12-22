// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Suspense, useMemo, useState, useSyncExternalStore } from 'react';
import { Box, Button, Typography } from '@mui/material';
import type { FieldDescriptor } from '../engine/rv-component-registry';
import { isFieldDisplayReadonly } from '../engine/rv-component-registry';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { commandRegistry } from './rv-command-registry';
import { ensureComponentCommandsRegistered } from './component-commands';
import { FieldEditor } from './rv-field-editors';
import { InspectorRow } from './rv-inspector-row';
import { fieldRowActionsFor } from './rv-field-row-actions';
import { inspectorFieldKey } from './inspector-field-touch';
import { getActiveEditTarget, getEditTargetVersion, subscribeEditTarget } from './rv-edit-target';
import type { RvExtrasEditorPlugin } from './rv-extras-editor';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { ERROR, FS, INK_MID } from './shared-sx';

export interface SchemaFamilyProps extends FieldRendererProps {
  heading: string;
  fields: readonly (readonly [string, FieldDescriptor])[];
  resetHint?: string;
}

const noSubscribe = () => () => {};
const noSnapshot = () => null;

/** Lazy family presentation: declared scalar semantics still select standard editors. */
export function SchemaFamilyFields(props: SchemaFamilyProps) {
  const targetVersion = useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const resetHint = getActiveEditTarget().persistsTo === 'variant' && props.fields.some(([, d]) => !isFieldDisplayReadonly(d))
    ? 'Changing a variant value resets the simulation.' : props.resetHint;
  return <Box>
    {props.heading && <Typography sx={{ px: 1, pt: 1, pb: 0.5, fontSize: FS.label, color: INK_MID }}>{props.heading}</Typography>}
    {resetHint && <Typography sx={{ px: 1, pb: 0.5, fontSize: FS.micro, color: INK_MID }}>{resetHint}</Typography>}
    {props.fields.map(([field, descriptor]) => <SchemaFamilyRow key={`${targetVersion}:${props.nodePath}:${props.componentType}:${field}`}
      {...props} field={field} descriptor={descriptor} />)}
  </Box>;
}

function SchemaFamilyRow({ field, descriptor, data = {}, viewer, nodePath, componentType }: SchemaFamilyProps & {
  field: string;
  descriptor: FieldDescriptor;
}) {
  useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const policy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const editor = viewer?.getPlugin('rv-extras-editor') as RvExtrasEditorPlugin | undefined;
  useSyncExternalStore(editor?.subscribe ?? noSubscribe, editor?.getSnapshot ?? noSnapshot);
  const editState = editor?.getFieldEditState(nodePath, componentType, field);
  const target = getActiveEditTarget();
  const disabled = !viewer || !target.available || policy.readOnlyInspector || isFieldDisplayReadonly(descriptor) || pending || editState?.kind === 'applying';
  const ctx = { viewer, nodePath, componentType, fieldName: field };
  const actions = disabled ? [] : fieldRowActionsFor(ctx);
  const actionIds = JSON.stringify(actions.map(action => action.id));
  const valueActions = useMemo(() => disabled ? [] : fieldRowActionsFor({ viewer, nodePath, componentType, fieldName: field }),
    [actionIds, disabled, viewer, nodePath, componentType, field]);
  const authored = Object.prototype.hasOwnProperty.call(data, field) ? data[field] : descriptor.default;
  const value = useSyncExternalStore(listener => {
    const removers = valueActions.map(action => action.subscribeValue?.(listener));
    return () => removers.forEach(remove => remove?.());
  }, () => {
    for (const action of valueActions) {
      const current = action.readValue?.(ctx);
      if (current !== undefined) return current;
    }
    return authored;
  });
  const commit = async (value: unknown) => {
    if (!viewer || disabled) return;
    setPending(true);
    setError(undefined);
    try {
      // This existing command delegates to editor.setField in the asset editor,
      // and uses the existing overlay/variant target in a scene projection.
      ensureComponentCommandsRegistered();
      const result = await commandRegistry.execute<{ error?: string; reason?: string; rejected?: { reason: string }[] }>('component.setFields', {
        path: nodePath, type: componentType, props: JSON.stringify({ [field]: value }),
      }, { origin: 'ui', viewer });
      if (!result.ok) setError(result.reason);
      else setError(result.value.error ?? result.value.reason ?? result.value.rejected?.[0]?.reason);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setPending(false); }
  };
  const refusal = editState?.kind === 'error' ? editState.reason : error;
  return <Box data-component-field={field}>
    <InspectorRow label={descriptor.label ?? field} labelTitle={field}
      dataAttrs={{ 'data-rv-button-id': inspectorFieldKey(nodePath, componentType, field) }}
      trailing={<Suspense fallback={null}>{actions.map(action => <action.component key={action.id} {...ctx} />)}</Suspense>}>
      {editState?.kind === 'confirm' && !disabled ? <Box role="alertdialog" aria-label={`Apply ${field}`}>
        <Typography sx={{ fontSize: FS.micro }}>Applying this value resets the simulation to t = 0.</Typography>
        <Button size="small" onClick={() => editor?.confirmFieldEdit(nodePath, componentType, field)}>Apply and reset</Button>
        <Button size="small" onClick={() => editor?.cancelFieldEdit(nodePath, componentType, field)}>Cancel</Button>
      </Box> : disabled ? <Typography sx={{ fontSize: FS.label }}>{String(value)} {descriptor.unit}</Typography>
        : <FieldEditor fieldName={field} value={value} onChange={next => { void commit(next); }} editable
          fieldType={descriptor.type === 'boolean' ? 'boolean' : 'number'} unit={descriptor.unit}
          min={descriptor.min} max={descriptor.max} step={descriptor.step} integer={descriptor.integer} />}
    </InspectorRow>
    {refusal && <Typography role="alert" sx={{ px: 1, fontSize: FS.micro, color: ERROR }}>{refusal}</Typography>}
  </Box>;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a — inspector row of `SceneSettings.fixedTimeStepHz` (the scene
 * root's simulation step).
 *
 * A registered field presentation (inspector-editors 3) that COMPOSES the standard
 * `NumberOptionsEditor` (inspector-editors 1, 2: a number in Hz with the schema's
 * option list, also when the file has no value; 11: the unit labels every item).
 * The edit is the registered command `scene.setFixedTimeStepHz` (commands-mcp 1, 2;
 * inspector-editors 5): the scene root is no glTF node, so the generic field write
 * could not persist it. A refusal shows beside the field. While the simulation has
 * run, the row discloses BEFORE the choice that the step takes effect at the next
 * reset (inspector-editors 6), and while the stored and the running step differ it
 * says which one runs. On a placed model's root the value is shown read-only with
 * the reason (placements never decide the step).
 */

import { useId, useState, useSyncExternalStore } from 'react';
import { Box, Typography } from '@mui/material';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorRow } from './rv-inspector-row';
import { EnumEditor, NumberEditor, NumberOptionsEditor } from './rv-field-editors';
import { getFieldUnit } from './rv-inspector-helpers';
import { commandRegistry } from './rv-command-registry';
import { ERROR, FS, INK_LOW } from './shared-sx';
import { getFieldDescriptor } from '../engine/rv-component-registry';
import { simStepRevision, subscribeSimStep } from '../engine/rv-sim-step';
import {
  ensureSceneSettingsCommandsRegistered, SET_FIXED_TIME_STEP_HZ_COMMAND,
  COLLISION_SETTINGS_EFFECT, COLLISION_AUTOMATIC_UNAVAILABLE, collisionDerivationDeclared,
} from './scene-settings-commands';

const TYPE = 'SceneSettings';
const FIELD = 'fixedTimeStepHz';
const LABEL = 'Simulation Step';

/**
 * The step control itself — one view of `scene.setFixedTimeStepHz`, shared by the
 * inspector row and Settings ▸ Simulation. `value` = the stored step (absent → the
 * schema default is shown); `readOnlyReason` = why this root cannot decide it.
 */
export function SimStepControl({ viewer, value, readOnlyReason, label = LABEL, onEdit }: {
  viewer: FieldRendererProps['viewer'];
  value: unknown;
  readOnlyReason?: string | null;
  label?: string;
  onEdit?: FieldRendererProps['onEdit'];
}) {
  useSyncExternalStore(subscribeSimStep, simStepRevision, simStepRevision);
  const [refusal, setRefusal] = useState<string | null>(null);
  const descriptor = getFieldDescriptor(TYPE, FIELD);
  const options = descriptor?.options ?? [];
  const unit = getFieldUnit(TYPE, FIELD);
  const shown = typeof value === 'number' ? value : (value == null ? descriptor?.default : value);
  const editable = !!viewer && !readOnlyReason;
  const runningHz = viewer?.loop?.fixedTimeStepHz;
  const simRan = (viewer?.simTime ?? 0) > 0;
  const pending = editable && typeof shown === 'number' && runningHz !== undefined && runningHz !== shown;

  const commit = (hz: number): void => {
    if (!viewer) return;
    if (onEdit) { onEdit(hz); return; }
    ensureSceneSettingsCommandsRegistered();
    setRefusal(null);
    void commandRegistry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz }, { origin: 'ui', viewer }).then((r) => {
      if (!r.ok) setRefusal(r.reason);
    });
  };

  const note = (text: string, color = INK_LOW, role?: 'alert') => (
    <InspectorRow label="">
      <Typography role={role} sx={{ fontSize: FS.micro, color, overflowWrap: 'anywhere' }}>{text}</Typography>
    </InspectorRow>
  );

  return (
    <>
      <InspectorRow label={label} labelTitle={`${FIELD} — fixed simulation step rate`}>
        <Box sx={{ width: '100%', minWidth: 0 }}>
          <NumberOptionsEditor value={shown} options={options} unit={unit} disabled={!editable}
            ariaLabel={label} onChange={commit} />
        </Box>
      </InspectorRow>
      {readOnlyReason && note(readOnlyReason)}
      {editable && simRan && note('A new step takes effect at the next simulation reset.')}
      {pending && note(`Running at ${runningHz} ${unit ?? 'Hz'} until the next reset.`)}
      {refusal && note(refusal, ERROR, 'alert')}
    </>
  );
}

/** The inspector row (registered presentation of `SceneSettings.fixedTimeStepHz`). */
export function SceneSettingsStepFieldRenderer({ value, nodePath, viewer, onEdit, displayLabel, writeCommand }: FieldRendererProps) {
  useSyncExternalStore(subscribeSimStep, simStepRevision, simStepRevision);
  const node = viewer?.registry?.getNode(nodePath) ?? null;
  const isMain = !!viewer && !!node && node === viewer.currentModelRoot;
  return (
    <SimStepControl viewer={viewer} value={value} label={displayLabel} onEdit={writeCommand ? onEdit : undefined}
      readOnlyReason={isMain ? null : 'Ignored: only the main model sets the simulation step.'} />
  );
}

/** Value composition keeps the standard row's target, errors and read-only gates. */
export function SceneSettingsCollisionPairsFieldRenderer({ value, viewer, fieldName, nodePath, onEdit }: FieldRendererProps) {
  const hintId = useId();
  const commercial = collisionDerivationDeclared(viewer);
  const descriptor = getFieldDescriptor(TYPE, fieldName);
  const options = Object.keys(descriptor?.enumMap ?? {});
  const raw = viewer?.registry?.getNode(nodePath)?.userData.realvirtual?.SceneSettings;
  const shown = raw && Object.hasOwn(raw, fieldName) ? String(raw[fieldName]) : value == null ? 'default' : String(value);
  const choices = ['default', ...options];
  if (!choices.includes(shown)) choices.push(shown);
  return <Box sx={{ width: '100%', minWidth: 0 }}>
    <EnumEditor value={shown} options={choices} ariaLabel={fieldName} describedBy={hintId} disabled={!onEdit}
      disabledOptions={commercial ? [] : ['Automatic']}
      labels={{ default: 'Viewer default (Marked roles)', Marked: 'Marked roles', Automatic: 'Automatic' }}
      onChange={next => onEdit?.(next === 'default' ? null : next)} />
    <Typography id={hintId} sx={{ fontSize: FS.micro, color: INK_LOW, overflowWrap: 'anywhere' }}>
      {COLLISION_SETTINGS_EFFECT}{!commercial && `. ${COLLISION_AUTOMATIC_UNAVAILABLE}`}
    </Typography>
  </Box>;
}

/** Schema numbers, units and strict positive bounds; opening never authors a default. */
export function SceneSettingsCollisionToleranceFieldRenderer({ value, fieldName, onEdit, ruleCheck }: FieldRendererProps) {
  const descriptor = getFieldDescriptor(TYPE, fieldName);
  const shown = value ?? descriptor?.default;
  return <NumberEditor value={typeof shown === 'number' || typeof shown === 'string' ? shown : String(shown)}
    unit={getFieldUnit(TYPE, fieldName)} min={descriptor?.exclusiveMin === 0 ? Number.MIN_VALUE : descriptor?.min}
    max={descriptor?.max} step={descriptor?.step ?? 0.01} rangeBehavior="reject" liveCommit={false}
    ariaLabel={fieldName} disabled={!onEdit}
    validate={next => !Number.isFinite(next) || next <= 0 ? 'Enter a finite number greater than 0.' : ruleCheck?.refusal(next) ?? null}
    onChange={next => onEdit?.(next)} />;
}

// Registered lazily by rv-scene-settings-field-renderer-lazy.ts (start-path budget).

/** Canonical enum values, with receiver-facing workspace names. The row owns commits. */
export function SceneSettingsSharingFieldRenderer({ value, fieldName, onEdit }: FieldRendererProps) {
  const descriptor = getFieldDescriptor(TYPE, fieldName);
  const options = Object.keys(descriptor?.enumMap ?? {});
  const shown = String(value ?? descriptor?.default ?? 'none');
  return <EnumEditor value={shown} options={options.includes(shown) ? options : [shown, ...options]}
    labels={{ none: 'No workspace lock', viewer: 'Viewer', hmi: 'HMI', commissioning: 'Commissioning', des: 'DES', planner: 'Planner' }}
    ariaLabel={fieldName} disabled={!onEdit} onChange={next => onEdit?.(next)} />;
}

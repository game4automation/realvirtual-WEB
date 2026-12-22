// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * PLC signal card (plan-2837). The header in ComponentSection owns the live value.
 * Symbol and type changes go through command previews. Authored fields use FieldRow,
 * including the multiline Comment. Commissioning keeps the model read-only but can
 * edit CONNECT bindings. Viewer and HMI show only symbol, type and the full comment.
 */
import { lazy, Suspense, useId, useState, useSyncExternalStore } from 'react';
import { IconButton, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from '@mui/material';
import { DriveFileRenameOutline } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import { getFieldDescriptor } from '../engine/rv-component-registry';
import { signalNameClaimCount } from '../engine/rv-signal-construction';
import { isReleased } from '../rv-release-gate';
import { FieldRow, type FieldRowProps } from './rv-field-row';
import { fieldDisplayLabel } from './rv-field-label';
import { InspectorRow } from './rv-inspector-row';
import { FieldMessage } from './rv-inspector-hint';
import { SignalRenameDialog } from './SignalRenameDialog';
import { useCommandView } from './rv-command-view';
import { SIGNAL_RENAME_COMMAND } from './problems-store';
import { signalNameForPath } from './use-signal-usages';
import { baseComponentType } from './rv-inspector-helpers';
import { PlcBindingSection, showInProblems } from './rv-plc-binding-section';
import { SignalTypeSelectRow } from './rv-signal-type-selects';
import { signalInspectorView } from './signal-inspector';
import { ACCENT, compactToggleGroupSx, FS, ICON_SIZE, INK_LOW, INK_MID, MONO } from './shared-sx';

export { signalInspectorView, summarizeBinding } from './signal-inspector';
export { collectBindingPlaces } from './rv-plc-binding-section';

const SignalTypeChangeDialog = lazy(() => import('./SignalTypeChangeDialog').then(m => ({ default: m.SignalTypeChangeDialog })));

export const SIGNAL_RENAME_HINT = 'Rename the signal and every reference to it';
export const SIGNAL_RENAME_UNAVAILABLE = 'Renaming this signal is not available here';

const signalType = /^PLC(Input|Output)(Bool|Int|Float|Text)$/;

export function describeSignalType(componentType: string): string {
  const base = baseComponentType(componentType);
  const match = base.match(signalType);
  return match ? `PLC ${match[1]} · ${match[2]}` : base;
}

export interface PLCSignalSectionsProps {
  viewer: RVViewer | null;
  nodePath: string;
  componentType: string;
  data: Record<string, unknown>;
  readOnly?: boolean;
  readOnlyFields?: readonly string[];
  isFieldVisible?: (fieldName: string) => boolean;
  fieldRowProps?: (name: string) => Omit<FieldRowProps, 'status' | 'value'>;
  onFieldEdit?: (fieldName: string, value: unknown) => void;
}

function SignalTypeRows({ viewer, nodePath, componentType, editable }: {
  viewer: RVViewer | null; nodePath: string; componentType: string; editable: boolean;
}) {
  const [target, setTarget] = useState<string>();
  const match = componentType.match(signalType);
  // Until the preview switch is released, type and direction stay the 6.11.4 selects (Quick Edit commands).
  if (editable && viewer && match && !isReleased('signals.typeSwitch')) {
    return <SignalTypeSelectRow viewer={viewer} nodePath={nodePath} direction={match[1]} type={match[2]} />;
  }
  if (!editable || !viewer || !match || match[2] === 'Text') {
    return <InspectorRow label="Type" wideField>
      <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{describeSignalType(componentType)}</Typography>
    </InspectorRow>;
  }

  const [, direction, kind] = match;
  const group = (label: string, options: string[], current: string, toType: (value: string) => string) => (
    <InspectorRow label={label}>
      <ToggleButtonGroup exclusive size="small" value={current} aria-label={label}
        sx={compactToggleGroupSx(ACCENT, '79,195,247')}
        onChange={(_, value: string | null) => { if (value) setTarget(toType(value)); }}>
        {options.map(option => <ToggleButton key={option} value={option}>{option}</ToggleButton>)}
      </ToggleButtonGroup>
    </InspectorRow>
  );
  return <>
    {group('Type', ['Bool', 'Int', 'Float'], kind, value => `PLC${direction}${value}`)}
    {group('Direction', ['Input', 'Output'], direction, value => `PLC${value}${kind}`)}
    {target && <Suspense fallback={null}>
      <SignalTypeChangeDialog viewer={viewer} path={nodePath} type={target} onClose={() => setTarget(undefined)} />
    </Suspense>}
  </>;
}

export function PLCSignalSections(props: PLCSignalSectionsProps) {
  const modes = props.viewer?.modes;
  const mode = useSyncExternalStore(modes?.subscribe ?? (() => () => {}), () => modes?.activeMode);
  const view = signalInspectorView({ mode, readOnly: props.readOnly });
  // A mode change also dismisses any editor opened with the previous permissions, and another
  // signal never inherits an open dialog or draft (6.11.4 quick fix keyed by document and node).
  return <SignalRows key={`${view}:${props.viewer?.documentOpenId}:${props.nodePath}:${props.componentType}`} {...props} view={view} />;
}

function SignalRows({ viewer, nodePath, componentType, data, view, readOnlyFields,
  isFieldVisible, fieldRowProps, onFieldEdit }: PLCSignalSectionsProps & { view: ReturnType<typeof signalInspectorView> }) {
  const author = view === 'author';
  const base = baseComponentType(componentType);
  const [renameOpen, setRenameOpen] = useState(false);
  const warningId = useId();
  const localName = typeof data.Name === 'string' && data.Name ? data.Name : nodePath.split('/').pop() ?? nodePath;
  // CONNECT and collisions use the registered name until a rename commits or a reload binds it.
  const runtimeName = signalNameForPath(viewer, nodePath) ?? localName;
  const claims = viewer?.signalStore ? signalNameClaimCount(viewer.signalStore, runtimeName) : 0;
  const placementLocal = isReleased('signals.placementLocal');
  const canRename = author && viewer != null && !readOnlyFields?.includes('Name');
  const rename = useCommandView(canRename ? {
    id: SIGNAL_RENAME_COMMAND,
    args: () => ({ path: nodePath, newName: runtimeName || nodePath, dryRun: true }),
    invoke: () => setRenameOpen(true),
    viewer,
  } : null);
  const renameTitle = rename.disabled ? (rename.reason ?? SIGNAL_RENAME_UNAVAILABLE) : SIGNAL_RENAME_HINT;
  const clickable = canRename && !rename.disabled;

  function field(name: string) {
    if (isFieldVisible?.(name) === false) return null;
    const editable = author && !readOnlyFields?.includes(name) && (fieldRowProps != null || onFieldEdit != null);
    // Read-only rows never ask for edit props: the host's edit state is not wired in every inspector.
    const props = editable ? fieldRowProps?.(name) : undefined;
    const descriptor = props?.descriptor ?? getFieldDescriptor(base, name);
    const label = name === 'OriginDataType' ? 'PLC data type' : descriptor?.label ?? fieldDisplayLabel(name);
    const raw = data[name] ?? descriptor?.default ?? '';
    const value = descriptor?.type === 'string' ? String(raw) : raw;
    if (!editable) {
      return <InspectorRow label={label} wideField sx={{ alignItems: 'start' }}>
        <Typography aria-readonly="true" sx={{ fontSize: FS.label, color: INK_MID, whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere', fontFamily: name === 'OriginDataType' ? MONO : undefined }}>
          {value === '' ? '—' : String(value)}
        </Typography>
      </InspectorRow>;
    }
    return <FieldRow key={name} {...(props ?? {
      fieldName: name, componentType, nodePath, viewer, signalStore: viewer?.signalStore ?? null,
      isOverridden: false, onReset: () => {}, onEdit: (v: unknown) => onFieldEdit?.(name, v),
    })} status="consumed" value={value} descriptor={descriptor && { ...descriptor, label }} />;
  }

  return <>
    <InspectorRow label="Symbol" wideField dataAttrs={rename.dataAttrs} trailing={canRename && (
      <Tooltip title={renameTitle} disableInteractive>
        <span>
          <IconButton size="small" aria-label={`Rename signal '${runtimeName}'`} data-testid="rv-signal-rename-open"
            disabled={rename.disabled} onClick={rename.onClick} sx={{ p: 0.25 }}>
            <DriveFileRenameOutline sx={{ fontSize: ICON_SIZE.xs, color: INK_LOW }} />
          </IconButton>
        </span>
      </Tooltip>
    )}>
      <Typography data-testid="rv-signal-name" aria-readonly={clickable ? undefined : true} role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined} title={canRename ? renameTitle : localName}
        onClick={clickable ? rename.onClick : undefined}
        onKeyDown={clickable ? e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rename.onClick(); }
        } : undefined}
        sx={{ flex: 1, minWidth: 0, fontSize: FS.label, fontFamily: MONO, color: INK_MID, overflowWrap: 'anywhere',
          cursor: clickable ? 'pointer' : 'default',
          ...(clickable && { '&:hover, &:focus-visible': { textDecoration: 'underline' } }) }}>
        {localName}
      </Typography>
    </InspectorRow>
    {claims > 1 && <FieldMessage id={warningId} severity="warning" action={showInProblems(viewer)}
      text={`Duplicate symbol — ${claims} signals share this name in this scope.`} />}
    {canRename && renameOpen && <SignalRenameDialog open onClose={() => setRenameOpen(false)}
      viewer={viewer} nodePath={nodePath} currentName={runtimeName} />}
    {view !== 'read' && placementLocal && <InspectorRow label="Runtime name" wideField>
      <Typography aria-readonly="true" sx={{ fontSize: FS.label, fontFamily: MONO, color: INK_MID, overflowWrap: 'anywhere' }}>
        {runtimeName || '—'}
      </Typography>
    </InspectorRow>}
    <SignalTypeRows viewer={viewer} nodePath={nodePath} componentType={base}
      editable={author && !readOnlyFields?.includes('Type')} />
    {field('Comment')}
    {author && placementLocal && field('Global')}
    {author && field('Unit')}
    {author && field('Format')}
    {author && base.endsWith('Text') && field('MaxLength')}
    {view !== 'read' && field('OriginDataType')}
    {view !== 'read' && <PlcBindingSection viewer={viewer} runtimeName={runtimeName} componentType={base}
      data={data} duplicate={claims > 1} />}
  </>;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isReleased } from '../../rv-release-gate';
import { Box, Typography } from '@mui/material';
import type { Object3D } from 'three';
import type { RVViewer } from '../../rv-viewer';
import { resolveMainConnectionMode } from '../../engine/rv-connection-mode-resolve';
import { isModelRoot } from '../../engine/rv-model-root';
import { legacySuppressGroundHint } from '../../engine/rv-scene-settings-fields';
import { subscribeUiMeta } from '../../engine/rv-ui-meta';
import { fieldWriteCommandOf, getSchemaRegistrationEpoch,
  subscribeSchemaRegistration } from '../../engine/rv-component-registry';
import { ComponentSection } from '../rv-component-section';
import { getActiveEditTarget, getEditTargetVersion, subscribeEditTarget } from '../rv-edit-target';
import { getActiveAssetContext } from '../../editor/active-asset-store';
import { getSceneStore } from '../scene/scene-store-ref';
import { getViewLockPolicy } from '../../rv-view-lock-policy';
import { commandRegistry } from '../rv-command-registry';
import { ensureComponentCommandsRegistered } from '../component-commands';
import { PHYSICS_ENABLED_EFFECT, sceneSettingsEffect, ensureSceneSettingsCommandsRegistered } from '../scene-settings-commands';
import { InspectorSubheader } from '../rv-inspector-blocks';
import { FS } from '../shared-sx';
import { entryFields, legacyPresentationEntry, startSettingsEntry, visibleModelSettingsEntries, type ComponentSettingsEntry } from './model-settings-entries';
import { OperatorPanelLinks, ProjectLibrariesLink, SettingsCommandButton } from './model-settings-links';
import { AddActionButton } from '../rv-add-action-button';
import { isRootComponentType } from '../../engine/rv-root-component-types';

const NO_OVERRIDES = new Set<string>();
const noop = () => {};
const noSubscription = () => noop;

interface Owner { node: Object3D; type: string; data: Record<string, unknown> }
function componentOn(node: Object3D, type: string): Owner | null {
  const entries = Object.entries(node.userData.realvirtual ?? {});
  const found = entries.find(([key, data]) => key.replace(/_\d+$/, '') === type
    && data !== null && typeof data === 'object' && !Array.isArray(data));
  return found ? { node, type: found[0], data: found[1] as Record<string, unknown> } : null;
}

export interface ModelSettingsGroupProps { viewer: RVViewer; root: Object3D; readOnly?: boolean }

/** Root identity, document generation and target version also reset drafts on a same-path reopen. */
export default function ModelSettingsGroup(props: ModelSettingsGroupProps) {
  if (!isReleased('modelSettings.topNode')) return null;
  return <ActiveModelSettingsGroup {...props} />;
}

function ActiveModelSettingsGroup(props: ModelSettingsGroupProps) {
  useSyncExternalStore(props.viewer.modes?.subscribe ?? noSubscription, () => props.viewer.modes?.activeMode);
  const version = useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const active = getActiveAssetContext();
  const document = props.viewer.modes?.activeMode === 'editor' && active?.viewer === props.viewer
    ? active.doc.document : getSceneStore()?.document;
  // Owner commands replace the root block; re-read it on commit, undo and redo.
  useSyncExternalStore(document?.subscribe ?? noSubscription, () => document?.changeSeq ?? 0);
  useSyncExternalStore(subscribeSchemaRegistration, getSchemaRegistrationEpoch);
  useSyncExternalStore(subscribeUiMeta, () => visibleModelSettingsEntries().map(entry => entry.kind === 'component'
    ? `${entry.id}:${entryFields(entry).join(',')}` : entry.id).join('|'));
  if (!isModelRoot(props.root, props.viewer.currentModelRoot)) return null;
  return <BoundSettingsGroup key={`${props.viewer.documentOpenId}:${props.root.uuid}:${version}`}
    {...props} targetVersion={version} />;
}

function BoundSettingsGroup({ viewer, root, readOnly = false, targetVersion }: ModelSettingsGroupProps & { targetVersion: number }) {
  const openId = viewer.documentOpenId;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const isCurrent = () => mounted.current && viewer.currentModelRoot === root && viewer.documentOpenId === openId
    && getEditTargetVersion() === targetVersion;
  const canWrite = () => isCurrent() && !readOnly && !getViewLockPolicy().readOnlyInspector;
  return <Box aria-label="Model settings" data-testid="model-settings-group">
    <InspectorSubheader>Model settings</InspectorSubheader>
    {visibleModelSettingsEntries().map(entry => entry.kind === 'component'
      ? <SettingsComponent key={entry.id} entry={startSettingsEntry(entry, root.userData.realvirtual ?? {})} viewer={viewer} root={root} readOnly={readOnly}
          isCurrent={isCurrent} canWrite={canWrite} />
      : entry.kind === 'link' ? <OperatorPanelLinks key={entry.id} viewer={viewer} isCurrent={isCurrent} />
      : <Box key={entry.id} data-model-settings-entry={entry.id} sx={{ px: 1, py: 1 }}>
          <Typography sx={{ fontSize: FS.label }}>{entry.text}</Typography>
        </Box>)}
  </Box>;
}

function SettingsComponent({ entry, viewer, root, readOnly, isCurrent, canWrite }: {
  entry: ComponentSettingsEntry; viewer: RVViewer; root: Object3D; readOnly: boolean;
  isCurrent: () => boolean; canWrite: () => boolean;
}) {
  ensureSceneSettingsCommandsRegistered();
  const controller = entry.owner === 'controller' ? resolveMainConnectionMode(viewer) : null;
  const owner = entry.owner === 'controller'
    ? controller && componentOn(controller.node, entry.type) : componentOn(root, entry.type);
  const node = owner?.node ?? root, type = owner?.type ?? entry.type;
  const path = viewer.registry?.getPathForNode(node);
  const errorScope = `${node.uuid}:${type}`;
  const [errors, setErrors] = useState<{ scope: string; fields: Record<string, string | undefined> }>({ scope: errorScope, fields: {} });
  const fields = entryFields(entry);
  const presentation = legacyPresentationEntry(entry);
  const missing = !owner && entry.addable;
  // Keep field order and defaults in display state. ComponentSection never writes these seeded rows.
  const editable = !readOnly && !missing;
  const readOnlyFields = entry.id === 'layout' && viewer.modes?.activeMode !== 'planner'
    ? [...(entry.readOnlyFields ?? []), 'gridSizeMm'] : entry.readOnlyFields;
  const sameOwner = () => isCurrent() && viewer.registry?.getNode(path ?? '') === node;
  const report = (field: string, reason?: string) => {
    if (sameOwner()) setErrors(previous => ({ scope: errorScope,
      fields: { ...(previous.scope === errorScope ? previous.fields : {}), [field]: reason } }));
  };
  const fieldWriter = (field: string) => {
    ensureSceneSettingsCommandsRegistered();
    const command = fieldWriteCommandOf(entry.type, field);
    if (!command) return undefined;
    const declaredArg = entry.writeArguments?.[field];
    const args = Object.keys(commandRegistry.get(command)?.argsSchema ?? {});
    const argument = declaredArg ?? (args.length === 1 ? args[0] : undefined);
    return argument ? { command, argument } : undefined;
  };
  const commit = async (field: string, value: unknown) => {
    if (!canWrite() || !sameOwner() || !editable || readOnlyFields?.includes(field)) {
      return { ok: false, reason: 'The editing target is unavailable or read-only' };
    }
    ensureComponentCommandsRegistered();
    try {
      const result = await commandRegistry.execute<{ error?: string; reason?: string; rejected?: { reason: string }[] }>(
        'component.setFields', { path, type, props: JSON.stringify({ [field]: value }) },
        { viewer, origin: 'ui', isCurrent: sameOwner });
      const reason = result.ok ? result.value?.error ?? result.value?.reason ?? result.value?.rejected?.[0]?.reason : result.reason;
      report(field, reason);
      return reason ? { ok: false, reason } : { ok: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      report(field, reason);
      return { ok: false, reason };
    }
  };
  const section = (visible: readonly string[], more = false) => <ComponentSection
    key={`${node.uuid}:${type}:${more}`} node={node} nodePath={path ?? ''} componentType={type}
    label={more ? 'More start options' : entry.label} summary={entry.owner ? node.name : undefined}
    sectionId={`model-settings:${entry.id}${more ? ':more' : ''}`} fieldLabels={entry.fieldLabels}
    fields={visible} data={owner?.data ?? {}} overriddenFields={NO_OVERRIDES} consumedOnly hideActions
    isFieldVisible={field => visible.includes(field)} readOnlyFields={readOnlyFields}
    readOnlyLive={!editable || !path} fieldWriter={fieldWriter}
    onFieldEdit={commit} onFieldReset={noop} onResetComponent={noop} baseResetDisabled
    getFieldEditState={field => errors.scope === errorScope && errors.fields[field]
      ? { kind: 'error', reason: errors.fields[field]!, revision: 0 } : undefined}
    viewer={viewer} signalStore={viewer.signalStore}
    extraContent={!more && entry.id === 'start' && editable && path ? <SettingsCommandButton viewer={viewer}
      command="layout.capture" args={{ path, parts: ['camera'] }} isCurrent={() => canWrite() && sameOwner()}>
      Use current view</SettingsCommandButton> : undefined} />;
  return <Box data-model-settings-entry={entry.id}>
    {missing && <Box sx={{ px: 1, py: 0.5 }}>
      <Typography sx={{ fontSize: FS.label }}>Not set — viewer defaults apply</Typography>
      {!readOnly && path && (getActiveEditTarget().addComponent || isRootComponentType(type)) && <AddSettingsComponent viewer={viewer}
        path={path} type={entry.type} label={entry.label} isCurrent={() => canWrite() && sameOwner()} />}
    </Box>}
    {presentation && <SettingsComponent entry={presentation} viewer={viewer} root={root} readOnly={readOnly}
      isCurrent={isCurrent} canWrite={canWrite} />}
    {section(fields)}
    {entry.id === 'scene' && typeof (owner?.data as Record<string, unknown> | undefined)?.SuppressGround !== 'boolean'
      && legacySuppressGroundHint(root.userData) &&
      <Typography sx={{ px: 1, py: 0.5, fontSize: FS.label }}>
        This model hides the floor through a legacy hint until Hide floor is set.
      </Typography>}
    {(entry.id === 'presentation' || entry.id === 'start' || entry.id === 'sharing' || entry.id === 'scene') && <Typography sx={{ px: 1, py: 0.5, fontSize: FS.label }}>
      {sceneSettingsEffect(fields, true)}
    </Typography>}
    {entry.id === 'simulation' && <Typography sx={{ px: 1, py: 0.5, fontSize: FS.label }}>
      {PHYSICS_ENABLED_EFFECT}
    </Typography>}
    {!!entry.moreFields?.length && <Box component="details" sx={{ '& > summary:focus-visible': { outline: '2px solid currentColor' } }}>
      <Typography component="summary" sx={{ px: 1, fontSize: FS.label, cursor: 'pointer' }}>More start options</Typography>
      {section(entry.moreFields, true)}
    </Box>}
    {entry.id === 'layout' && !readOnly && <ProjectLibrariesLink />}
    {entry.id === 'layout' && viewer.modes?.activeMode !== 'planner' &&
      <Typography sx={{ px: 1, py: 0.5, fontSize: FS.label }}>Edit in the planner</Typography>}
  </Box>;
}

/**
 * "Not set": the filled add of the empty settings entry (R-ADD (c), plan-2701), a view of
 * the registry add command (ui-surfaces 8, commands-mcp 2); the refusal shows below it.
 */
function AddSettingsComponent({ viewer, path, type, label, isCurrent }: {
  viewer: RVViewer; path: string; type: string; label: string; isCurrent: () => boolean;
}) {
  const [error, setError] = useState<string>();
  ensureComponentCommandsRegistered();
  const command = viewer.modes?.activeMode !== 'editor' && isRootComponentType(type)
    ? 'component.addRoot' : 'editor.addComponent';
  const args = { path, type };
  return <>
    <AddActionButton variant="primary" label={`Add ${label}`} command={{ id: command, viewer, args: () => args, invoke: () => {
      if (!isCurrent()) return;
      setError(undefined);
      void commandRegistry.execute<{ error?: string; reason?: string }>(command, args, {
        origin: 'ui', viewer, isCurrent,
      }).then(result => {
        if (isCurrent()) setError(result.ok ? result.value?.error ?? result.value?.reason : result.reason);
      }).catch(err => { if (isCurrent()) setError(String(err)); });
    } }} />
    {error && <Typography role="alert" sx={{ fontSize: FS.micro }}>{error}</Typography>}
  </>;
}

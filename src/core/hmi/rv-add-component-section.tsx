// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * AddComponentSection — Unity-style "Add Component" affordance at the bottom
 * of the property inspector. Rendered ONLY while the active EditTarget
 * supports component authoring (i.e. the asset editor is active); outside the
 * editor the section is absent entirely.
 *
 * The candidate list combines registered authorable types and pending component
 * feature authoring declarations. Activation is awaited, then the entry dispatches
 * `editor.addComponent` (origin `ui`), which applies the schema defaults and owns every refusal.
 * The `_N` key dedup happens inside the document's addComponent.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Box,
  InputAdornment,
  ListItemText,
  Menu,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material';
import { Search } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import {
  getTypesWithCapability,
  getDisplayName,
} from '../engine/rv-component-registry';
// `isDriveExtension` lives in the schema-info data layer (plan-517): the same
// function gates this list AND sets `requiresDriveOnSameNode` in
// `web_component_schema`, so the inspector and what agents are told agree.
import { isDriveExtension, NON_AUTHORABLE_CREATE_VIA } from '../engine/rv-component-schema-info';
import { ensureComponentTypes, pendingAuthorableComponentTypes } from '../engine/rv-component-features';
import { getActiveEditTarget } from './rv-edit-target';
import { COMPONENT_CREATE_VIA_TYPES, componentCreateViaArgs, ensureComponentCreateViaCommands, type ComponentCreateViaType } from './rv-component-create-via';
import { commandRegistry } from './rv-command-registry';
import { ensureEditorCommandsRegistered } from './editor-command-descriptors';
import { useCommandView } from './rv-command-view';
import { AddActionButton } from './rv-add-action-button';
import { InspectorRow } from './rv-inspector-row';
import { ERROR, FS, ICON_SIZE, inspectorInputSx } from './shared-sx';

function CreateViaMenuItem({ type, viewer, nodePath, onResult }: {
  type: ComponentCreateViaType; viewer: RVViewer; nodePath: string; onResult: (reason: string | null) => void;
}) {
  const [pending, setPending] = useState(false);
  const id = NON_AUTHORABLE_CREATE_VIA[type];
  const args = () => componentCreateViaArgs(type, viewer, nodePath);
  const command = useCommandView({ id, args, viewer });
  return <MenuItem {...command.dataAttrs} disabled={pending || command.disabled} title={command.reason ?? undefined}
    onClick={() => {
      setPending(true);
      void commandRegistry.execute(id, args(), { origin: 'ui', viewer, buttonKey: command.buttonKey })
        .then(result => onResult(result.ok ? null : result.reason)).finally(() => setPending(false));
    }}>
    <ListItemText primary={`${type} - Create via ${command.label}`}
      secondary={command.reason} slotProps={{ primary: { sx: { fontSize: FS.body } }, secondary: { sx: { fontSize: FS.micro } } }} />
  </MenuItem>;
}

export interface AddComponentSectionProps {
  viewer: RVViewer;
  nodePath: string;
}

/** Types offered at the top of the list, in this order (plan-521: `Zone` is the
 *  preferred way to author stoppers, sensor boxes, clamps and lifts). */
const PREFERRED_TYPES: readonly string[] = ['Zone'];

function preferredRank(type: string): number {
  const i = PREFERRED_TYPES.indexOf(type);
  return i < 0 ? PREFERRED_TYPES.length : i;
}

export function AddComponentSection({ viewer, nodePath }: AddComponentSectionProps) {
  // Re-render on workspace-mode changes so the affordance appears/disappears
  // with the asset editor's EditTarget.
  useSyncExternalStore(viewer.modes.subscribe, viewer.modes.getSnapshot);
  const featureStatus = useSyncExternalStore(
    (onChange) => viewer.features.subscribe(onChange),
    () => viewer.features.statuses(),
  );
  const target = getActiveEditTarget();

  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const adding = useRef(false);
  useEffect(() => { if (anchor) ensureComponentCreateViaCommands(); }, [anchor]);
  useEffect(() => { setRefusal(null); }, [nodePath]);

  // Drive behaviours (`Drive_*`) and drive add-ons extend a Drive on the SAME
  // node — without one they would sit inert (their init() finds no Drive and
  // bails). They are offered only while the node carries a Drive, either as a
  // registered instance or as an authored rv_extras record.
  const nodeHasDrive = useMemo(() => {
    if (viewer.registry?.getByPath('Drive', nodePath)) return true;
    const rv = viewer.registry?.getNode(nodePath)?.userData?.realvirtual as Record<string, unknown> | undefined;
    return !!rv && Object.keys(rv).some((key) => key.replace(/_\d+$/, '') === 'Drive');
  }, [viewer, nodePath]);

  const candidates = useMemo(() => {
    if (!target.addComponent) return [];
    return [...new Set([
      ...getTypesWithCapability('authorable'),
      ...pendingAuthorableComponentTypes(viewer.features),
    ])]
      .filter((type) => nodeHasDrive || !isDriveExtension(type))
      .map((type) => ({ type, label: getDisplayName(type) }))
      .sort((a, b) => preferredRank(a.type) - preferredRank(b.type) || a.label.localeCompare(b.label));
  }, [viewer, target.addComponent, featureStatus, nodeHasDrive]);

  if (!target.addComponent) return null;

  const filtered = search
    ? candidates.filter((c) =>
        c.label.toLowerCase().includes(search.toLowerCase()) ||
        c.type.toLowerCase().includes(search.toLowerCase()))
    : candidates;

  const close = () => { setAnchor(null); setSearch(''); };
  const add = async (baseType: string) => {
    if (adding.current) return;
    adding.current = true;
    setPending(true);
    const editTarget = getActiveEditTarget();
    const node = viewer.registry?.getNode(nodePath);
    close();
    setRefusal(null);
    try {
      await ensureComponentTypes([baseType], viewer.features);
      // Do not apply a delayed click to a different document.
      if (getActiveEditTarget() !== editTarget) return;
      if (!node || viewer.registry?.getNode(nodePath) !== node) {
        console.warn('[AddComponent] Target node changed while the component feature was loading', nodePath);
        return;
      }
      if (!getTypesWithCapability('authorable').includes(baseType)) {
        throw new Error(`Component "${baseType}" is not authorable after activation`);
      }
      // commands-mcp 1+2 (plan-2520 D4, plan-2554): every entry is a view of `editor.addComponent`,
      // never a direct EditTarget add. The command owns the refusals (LogicStep node, MU on a Source
      // template, one collider per node ...), the schema defaults and the one undo step; its refusal
      // is shown here with the same text an agent gets.
      ensureEditorCommandsRegistered();
      const result = await commandRegistry.execute('editor.addComponent',
        { path: nodePath, type: baseType, propsJson: null }, { origin: 'ui', viewer });
      if (!result.ok) setRefusal(result.reason);
    } catch (error) {
      // FeatureLoader reports activation failures in Problems, including retry.
      console.error('[AddComponent] Could not add component', baseType, error);
    } finally {
      adding.current = false;
      setPending(false);
    }
  };

  const createVia = COMPONENT_CREATE_VIA_TYPES.filter(type => !search || type.toLowerCase().includes(search.toLowerCase()));
  return (
    <>
    {/* R-ADD (a), plan-2701: the add of the component list, centred over the full width. */}
    <AddActionButton
      label="Add Component"
      disabled={pending}
      menuOpen={!!anchor}
      onClick={(e) => setAnchor(e.currentTarget)}
    />
    {refusal && <InspectorRow label=""><Typography role="alert" sx={{ fontSize: FS.micro, color: ERROR }}>{refusal}</Typography></InspectorRow>}
      <Menu
        anchorEl={anchor}
        open={!!anchor}
        onClose={close}
        slotProps={{ paper: { sx: { minWidth: 220, maxHeight: 340 } } }}
      >
        <Box sx={{ px: 1, pb: 0.5 }} onKeyDown={(e) => e.stopPropagation()}>
          <TextField
            autoFocus
            size="small"
            fullWidth
            placeholder="Search components…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            InputProps={{
              sx: { ...inspectorInputSx, fontSize: FS.body },
              startAdornment: (
                <InputAdornment position="start">
                  <Search sx={{ fontSize: ICON_SIZE.sm }} />
                </InputAdornment>
              ),
            }}
          />
        </Box>
        {filtered.map((c) => (
          <MenuItem key={c.type} disabled={pending} onClick={() => { void add(c.type); }} sx={{ fontSize: FS.body, py: 0.5 }}>
            <ListItemText primaryTypographyProps={{ fontSize: FS.body }}>
              {c.label}
            </ListItemText>
          </MenuItem>
        ))}
        {createVia.map(type => <CreateViaMenuItem key={type} type={type} viewer={viewer} nodePath={nodePath}
          onResult={reason => { setRefusal(reason); close(); }} />)}
        {filtered.length === 0 && createVia.length === 0 && (
          <MenuItem disabled sx={{ fontSize: FS.body }}>No matching components</MenuItem>
        )}
      </Menu>
    </>
  );
}

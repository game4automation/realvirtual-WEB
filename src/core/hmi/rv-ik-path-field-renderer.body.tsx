// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-path-field-renderer.tsx — Custom inspector renderer for IKPath.Path.
 *
 * Shows the path's waypoints as a reusable ReorderableList: click a row to
 * select that IKTarget (which also triggers the 3D path visualizer), and reorder
 * with the up/down buttons. Reordering updates the runtime path order
 * through the shared scene commands. In the asset editor a shared ordered reference
 * picker commits through the inspector callback, including add, remove and reorder.
 *
 * Below the list, a command-bound action toggles the existing robot program
 * export window. Export options and output live exclusively in that window;
 * its preview and MCP dispatch the same `ik.program.export` command.
 *
 * Self-registers with the fieldRendererRegistry on import.
 */

import { lazy, Suspense, useState, useEffect, useSyncExternalStore } from 'react';
import { Typography } from '@mui/material';
import { ReorderableList, type ReorderableListItem } from './ReorderableList';
import { type FieldRendererProps } from './rv-field-renderer-registry';
import { LazyReferencePickerRow } from './LazyReferencePickerRow';
import { referenceTargetOf } from './rv-reference-field';
import { getActivePersistenceTarget, getActiveEditTarget } from './rv-edit-target';
import { getViewLockPolicy } from '../rv-view-lock-policy';
import { InspectorRow } from './rv-inspector-row';
import { commandRegistry } from './rv-command-registry';
import { ERROR, FS } from './shared-sx';
import type { ComponentRef } from '../engine/rv-node-registry';
import { isComponentReference, storedReferenceLabel } from '../engine/rv-node-path-rewrite.mjs';
import { resolveIKPathTarget } from '../engine/rv-ik-path-target';
import { EMPTY_SNAPSHOT } from '../engine/rv-selection-manager';

// Keep the window action outside startup registration; opening loads the export UI.
const RobotProgramExportRow = lazy(() => import('./RobotProgramExportRow'));
const RobotReferenceField = lazy(() => import('./rv-robot-field-editors').then(module => ({ default: module.RobotReferenceField })));

export function IKPathRobotRenderer({ value, fieldName, componentType, nodePath, viewer, onEdit }: FieldRendererProps) {
  const target = referenceTargetOf(componentType.replace(/_\d+$/, ''), fieldName);
  const disabled = !onEdit || !getActiveEditTarget().available || getViewLockPolicy().readOnlyInspector === true;
  return target ? <LazyReferencePickerRow fieldName={fieldName} componentType={componentType} value={value}
    target={target} nodePath={nodePath} viewer={viewer} emptyLabel="(parent robot)" disabled={disabled}
    onEdit={next => onEdit?.(next, true)} /> : null;
}

function lastSeg(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

function isRef(v: unknown): v is ComponentRef {
  // plan-769 Phase 3: THE guard — every stored form (path, address, kept path).
  return isComponentReference(v);
}

export function IKPathTargetsRenderer(props: FieldRendererProps) {
  if (getActivePersistenceTarget() === 'asset') return <>
    <Suspense fallback={null}><RobotReferenceField {...props} /></Suspense>
    <Suspense fallback={null}><RobotProgramExportRow nodePath={props.nodePath} viewer={props.viewer} /></Suspense>
  </>;
  return <SceneIKPathTargetsRenderer {...props} />;
}

function SceneIKPathTargetsRenderer({ value, fieldName, nodePath, viewer }: FieldRendererProps) {
  const initial = Array.isArray(value) ? (value as unknown[]).filter(isRef) : [];
  const [editStatus, setEditStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [order, setOrder] = useState<ComponentRef[]>(initial);

  // Re-sync when the underlying field changes (e.g. model reload).
  useEffect(() => {
    setOrder(Array.isArray(value) ? (value as unknown[]).filter(isRef) : []);
  }, [value]);

  // React to selection changes so the matching row highlights.
  const selection = useSyncExternalStore(
    viewer ? viewer.selectionManager.subscribe : noopSubscribe,
    viewer ? viewer.selectionManager.getSnapshot : emptySnapshot,
  );
  const primaryPath = selection.primaryPath;

  const registry = viewer?.registry ?? null;

  // Resolve each ref to its current node path (survives Three.js dedup renames),
  // so selection highlight + click selection use the registered path.
  // plan-769 Phase 3: an address-form ref (a web-saved file) is read by its owner's
  // document — its label stands in when nothing answers.
  const ownerNode = registry?.getNode(nodePath) ?? null;
  const resolved = order.map((ref) => {
    const written = ref.path ?? storedReferenceLabel(ref) ?? '';
    const node = typeof ref.path === 'string'
      ? (registry?.getNode(ref.path) ?? null)
      : (registry && ownerNode ? registry.storedNode(ownerNode, ref) : null);
    const cur = node ? (registry?.getPathForNode(node) ?? written) : written;
    return { ref, curPath: cur, valid: !!registry && !!ownerNode && !!resolveIKPathTarget(registry, ownerNode, ref) };
  });

  let ordinal = 0;
  const items: ReorderableListItem[] = resolved.map((r) => ({
    id: r.curPath, label: lastSeg(r.curPath), ordinal: r.valid ? String(++ordinal) : '\u2013',
  }));

  const handleSelect = (i: number) => {
    const cur = resolved[i]?.curPath;
    if (cur && viewer) viewer.selectionManager.select(cur);
  };

  // Load the same command family as MCP only when an author changes the list.
  const executeEdit = async (id: string, args: Record<string, unknown>): Promise<boolean> => {
    if (!viewer || busy) return false;
    setBusy(true);
    try {
      const mod = await import('../../plugins/mcp-bridge/rv-mcp-robot-tools');
      mod.ensureIkCommandsRegistered();
      const result = await commandRegistry.execute(id, args, { origin: 'ui', viewer });
      setEditStatus(result.ok ? '' : result.reason);
      return result.ok;
    } catch (error) {
      setEditStatus(`The waypoint edit failed: ${String(error)}. Inspect the path and retry.`);
      return false;
    } finally { setBusy(false); }
  };

  const handleReorder = async (from: number, to: number) => {
    if (busy) return;
    if (!await executeEdit('ik.target.reorder', { pathPath: nodePath, fromIndex: from, toIndex: to })) return;
    const next = [...order]; const [m] = next.splice(from, 1); next.splice(to, 0, m); setOrder(next);
  };

  const handleRemove = async (i: number) => {
    if (busy) return;
    if (!await executeEdit('ik.target.remove', { pathPath: nodePath, index: i })) return;
    setOrder(order.filter((_ref, index) => index !== i));
  };

  return (
    <>
      <ReorderableList
        title={fieldName}
        items={items}
        onReorder={handleReorder}
        onSelect={handleSelect}
        onRemove={(i) => handleRemove(i)}
        selectedId={primaryPath}
        emptyText="No targets"
      />
      {editStatus && <InspectorRow label=""><Typography role="status" sx={{ fontSize: FS.micro, color: ERROR }}>{editStatus}</Typography></InspectorRow>}
      <Suspense fallback={null}>
        <RobotProgramExportRow nodePath={nodePath} viewer={viewer} />
      </Suspense>
    </>
  );
}

// Stable no-op store fns for when viewer is null (keeps hook order stable).
const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY_SNAPSHOT;


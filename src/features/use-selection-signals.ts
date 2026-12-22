// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import { HierarchyRowActions } from '../core/hmi/HierarchySectionsHost';
import { sceneRow, type SceneTreeNode } from '../core/hmi/hierarchy-rows';
import { isSignalType } from '../core/hmi/hierarchy-utils';
import { useSignalUsageVersion } from '../core/hmi/use-signal-usages';
import { collectNodeSignals, resolveSignalAnchor, type NodeSignalEntry } from './selection-signals.collect';
import { useSignalsMode } from './selection-signals-preferences';

export interface SignalRow {
  key: string;
  entry: NodeSignalEntry;
  label: string;
  path: string;
  node?: SceneTreeNode;
}

function indexed(viewer: RVViewer, node: Object3D | null): node is Object3D {
  const path = node && viewer.registry?.getPathForNode(node);
  return !!path && viewer.registry?.getNodeExact(path) === node;
}

function snapshot(viewer: RVViewer, node: Object3D, revision: number) {
  const { entries } = collectNodeSignals(viewer, resolveSignalAnchor(viewer, node));
  const rows: SignalRow[] = [];
  const members = new Set<Object3D>();
  const names = new Set<string>();
  const duplicates = new Set<string>();
  const store = viewer.signalStore;
  const registry = viewer.registry;
  for (const entry of entries) {
    if (entry.unresolved) continue;
    const path = entry.nodePath ?? store?.getPath(entry.name);
    const object = path && registry?.getNodeExact(path);
    let nodeRow: SceneTreeNode | undefined;
    if (path && object && registry?.getPathForNode(object) === path && store?.exactNameForPath(path) === entry.name) {
      const row = sceneRow(object, {
        getPathForNode: () => path, modelRoot: viewer.currentModelRoot, overlay: null, hideRuntime: true,
      });
      if (!row.chunk && row.types.some(isSignalType)) {
        members.add(object);
        nodeRow = row;
        // A section presents a flat list of leaves, even for signals with children.
        row.hasChildren = false;
      }
    }
    const label = nodeRow?.name ?? entry.name.slice(entry.name.lastIndexOf('.') + 1);
    if (names.has(label)) duplicates.add(label);
    names.add(label);
    rows.push({ entry, label, node: nodeRow, path: path ?? entry.name,
      key: nodeRow?.object.uuid ?? 'name-' + encodeURIComponent(entry.name) });
  }
  // Resolve collisions over the complete snapshot, including offscreen rows.
  // Never change the path used by the badge or the object used for selection.
  for (const row of rows) {
    if (duplicates.has(row.label)) {
      const prefix = row.entry.name.slice(0, row.entry.name.lastIndexOf('.') + 1);
      row.label = prefix + row.label;
    }
    if (row.node) row.node.displayLabel = row.label;
  }
  return {
    viewer, root: viewer.currentModelRoot, openId: viewer.documentOpenId, node, revision,
    rows, members, unresolved: entries.length - rows.length,
  };
}

type Snapshot = ReturnType<typeof snapshot>;
function valid(viewer: RVViewer, value: Snapshot | null): value is Snapshot {
  return !!value && viewer === value.viewer && viewer.currentModelRoot === value.root
    && viewer.documentOpenId === value.openId && indexed(viewer, value.node);
}

/** A portal can take the pointer from the panel. Wait for the next settled
 * canvas hover before dropping the held list. */
function useHover(viewer: RVViewer, enabled: boolean, revision: number) {
  const panelRef = useContext(HierarchyRowActions)?.panelRef;
  const [hover, setHover] = useState<Snapshot | null>(null);
  const version = useRef(revision);
  useLayoutEffect(() => { version.current = revision; }, [revision]);
  useLayoutEffect(() => {
    setHover(null);
    if (!enabled) return;
    const panel = panelRef?.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inside = panel?.matches(':hover') ?? false;
    const cancel = () => { clearTimeout(timer); timer = undefined; };
    const reset = () => { cancel(); setHover(null); };
    const enter = () => { inside = true; };
    const leave = () => { inside = false; };
    panel?.addEventListener('pointerenter', enter);
    panel?.addEventListener('pointerleave', leave);
    const off = viewer.on('object-hover', hit => {
      cancel();
      const node = hit?.node ?? null;
      const root = viewer.currentModelRoot, id = viewer.documentOpenId;
      timer = setTimeout(() => {
        if (viewer.isDisposed || root !== viewer.currentModelRoot || id !== viewer.documentOpenId) return;
        if (node && indexed(viewer, node)) setHover(snapshot(viewer, node, version.current));
        else if (!inside) setHover(null);
      }, 150);
    });
    const clear = viewer.on('model-cleared', reset);
    const opened = viewer.on('document-opened', reset);
    return () => {
      cancel(); off(); clear(); opened();
      panel?.removeEventListener('pointerenter', enter);
      panel?.removeEventListener('pointerleave', leave);
    };
  }, [enabled, panelRef, viewer]);
  return enabled && valid(viewer, hover) ? hover : null;
}

export function useSelectionSignals(viewer: RVViewer) {
  const mode = useSignalsMode();
  const revision = useSignalUsageVersion(viewer);
  const manager = viewer.selectionManager;
  const selection = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const hover = useHover(viewer, mode === 'Hover', revision);
  const [shown, show] = useState<Snapshot | null>(null);
  const [cleared, setCleared] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const previous = useRef({ selection, hover, mode });
  useEffect(() => {
    const reset = () => { show(null); setEpoch(value => value + 1); };
    const clear = viewer.on('model-cleared', () => { reset(); setCleared(true); });
    const load = viewer.on('model-loaded', () => { reset(); setCleared(false); });
    const opened = viewer.on('document-opened', reset);
    return () => { clear(); load(); opened(); };
  }, [viewer]);

  // A row selection keeps this list. A selection outside it or another
  // settled hover replaces the display-only breadcrumb override.
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { selection, hover, mode };
    if (cleared || mode === 'Off' || viewer.isDisposed) { show(null); return; }
    const primary = selection.primaryNode;
    const source = hover?.node ?? primary;
    if (!indexed(viewer, source)) { show(null); return; }
    const retain = valid(viewer, shown) && mode === last.mode && hover === last.hover
      && (selection === last.selection || (primary && shown.members.has(primary)));
    const target = retain && shown ? shown.node : source;
    if (valid(viewer, shown) && shown.node === target && shown.revision === revision) return;
    show(hover?.node === target && hover.revision === revision ? hover : snapshot(viewer, target, revision));
  }, [viewer, mode, selection, hover, revision, shown, cleared, epoch]);

  return {
    mode,
    selection,
    shown: mode !== 'Off' && valid(viewer, shown) ? shown : null,
    goUp: (parent: Object3D) => { if (indexed(viewer, parent)) show(snapshot(viewer, parent, revision)); },
  };
}

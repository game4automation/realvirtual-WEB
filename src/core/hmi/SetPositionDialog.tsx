// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SetTransformDialog — floating window for setting position and rotation of
 * layout objects.
 *
 * A context window on the `FloatingPanel` shell (plan-2578, ui-surfaces W1/W3,
 * fixed panelId `set-position`): it stays non-modal because the gizmo and the
 * selection keep working while it is open (the values follow them, polled
 * below). The shell brings drag, the X "Close", Escape through the window stack
 * and the z of the floating band — the hand-built fixed paper at z 2000 is gone.
 *
 * Reads the selected node the SAME way as PropertyInspector: via
 * useEditorState(s => s.selectedNodePath) + viewer.registry.getNode().
 * This guarantees both panels always show the same values.
 */

import { useState, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  Button,
  Box,
  Typography,
  IconButton,
  Tooltip,
} from '@mui/material';
import { RestartAlt } from '@mui/icons-material';
import { MathUtils } from 'three';
import type { RVViewer } from '../rv-viewer';
import { USER_PAUSE_REASON } from '../engine/rv-constants';
import { Vector3Editor } from './rv-field-editors';
import { useViewer } from '../../hooks/use-viewer';
import { FloatingPanel } from './FloatingPanel';
import { useEditorState } from '../../hooks/use-editor-plugin';

// ─── Module-level open/close store (minimal — just tracks open state) ───

const SET_POSITION_WINDOW = { panelId: 'set-position' } as const;

let _open = false;
const _listeners = new Set<() => void>();
function notify() { for (const l of _listeners) l(); }

/** Open the Set Transform dialog. Syncs the extras editor selection so the dialog reads the correct node. */
export function openSetPositionDialog(viewer: RVViewer, paths: string[]): void {
  // Ensure the extras editor's selectedNodePath matches the target path.
  // PropertyInspector reads from this same source, so this keeps them in sync.
  if (paths.length > 0) {
    const editorPlugin = viewer.getPlugin?.('rv-extras-editor') as
      { selectNode?: (path: string, showInspector: boolean) => void } | undefined;
    if (editorPlugin?.selectNode) {
      editorPlugin.selectNode(paths[0], false);
    }
  }
  _open = true;
  notify();
}

/** Close the Set Transform dialog. */
export function closeSetPositionDialog(): void {
  if (!_open) return;
  _open = false;
  notify();
}

/** Open state for the `set-position` window opener (plan-2578 P4, core-window-openers). */
export function subscribeSetPositionDialog(listener: () => void) {
  _listeners.add(listener);
  return () => { _listeners.delete(listener); };
}
export function isSetPositionDialogOpen() { return _open; }
const subscribe = subscribeSetPositionDialog;
const getSnapshot = isSetPositionDialogOpen;

// ─── Component ──────────────────────────────────────────────────────────

export function SetPositionDialog() {
  const open = useSyncExternalStore(subscribe, getSnapshot);
  const viewer = useViewer();
  const selectedPath = useEditorState((s) => s.selectedNodePath);

  const [position, setPosition] = useState({ x: 0, y: 0, z: 0 });
  const [rotation, setRotation] = useState({ x: 0, y: 0, z: 0 });
  const editingRef = useRef(false);

  // Get the node — same way as PropertyInspector, with fallback to SelectionManager
  let node = selectedPath ? viewer.registry?.getNode(selectedPath) ?? null : null;
  if (!node) {
    // Fallback: try the SelectionManager's primary path
    const selPath = viewer.selectionManager?.getSnapshot().primaryPath;
    if (selPath) node = viewer.registry?.getNode(selPath) ?? null;
  }

  // Read transform from node into local state
  const readNodeTransform = useCallback(() => {
    if (!node) return;
    setPosition({
      x: +node.position.x.toFixed(4),
      y: +node.position.y.toFixed(4),
      z: +node.position.z.toFixed(4),
    });
    setRotation({
      x: +MathUtils.radToDeg(node.rotation.x).toFixed(2),
      y: +MathUtils.radToDeg(node.rotation.y).toFixed(2),
      z: +MathUtils.radToDeg(node.rotation.z).toFixed(2),
    });
  }, [node]);

  // Seed on open
  useEffect(() => {
    if (!open) return;
    readNodeTransform();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedPath]);

  // Poll at 200ms for live gizmo updates
  useEffect(() => {
    if (!open) return;
    const id = setInterval(() => {
      if (!editingRef.current) readNodeTransform();
    }, 200);
    return () => clearInterval(id);
  }, [open, readNodeTransform]);

  // Apply user edits
  const applyTransform = useCallback((pos: { x: number; y: number; z: number }, rot: { x: number; y: number; z: number }) => {
    if (!node) return;
    const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    if (rv?.LayoutObject?.Locked) return;

    node.position.set(pos.x, pos.y, pos.z);
    node.rotation.set(MathUtils.degToRad(rot.x), MathUtils.degToRad(rot.y), MathUtils.degToRad(rot.z));
    node.updateMatrixWorld(true);

    // Auto-stop the simulation when the user changes a placed object's
    // transform via the dialog. Uses the user-owned pause reason so the
    // toolbar Play button (or Space) resumes it.
    viewer.setSimulationPaused?.(USER_PAUSE_REASON, true);

    const path = viewer.registry?.getPathForNode(node) ?? selectedPath ?? '';
    viewer.emit('layout-transform-update', {
      path,
      position: [pos.x, pos.y, pos.z] as [number, number, number],
      rotation: [rot.x, rot.y, rot.z] as [number, number, number],
    });
    viewer.markRenderDirty();
  }, [node, viewer, selectedPath]);

  const handlePositionChange = useCallback((v: { x: number; y: number; z: number }) => {
    editingRef.current = true;
    setPosition(v);
    applyTransform(v, rotation);
    setTimeout(() => { editingRef.current = false; }, 300);
  }, [applyTransform, rotation]);

  const handleRotationChange = useCallback((v: { x: number; y: number; z: number }) => {
    editingRef.current = true;
    setRotation(v);
    applyTransform(position, v);
    setTimeout(() => { editingRef.current = false; }, 300);
  }, [applyTransform, position]);

  if (!open || !node) return null;

  const labelSx = { fontSize: 10, color: 'text.secondary', width: 55, flexShrink: 0 };

  // Escape, the X, drag and the z band come from the shell (W8/W10/W12).
  return (
    <FloatingPanel
      open
      onClose={closeSetPositionDialog}
      // X/Escape = `ui.panel.close {panelId:'set-position'}` (plan-2578 P4).
      registeredWindow={SET_POSITION_WINDOW}
      title="Set Transform"
      panelId="set-position"
      fixedWidth={320}
      autoHeight
      resizable={false}
      anchorToClick={false}
      persistGeometry={false}
      defaultPosition={{ x: Math.round(window.innerWidth / 2 - 160), y: Math.round(window.innerHeight / 2 - 120) }}
    >
      {/* Position */}
      <Box sx={{ px: 1.5, pt: 1, pb: 0.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', mb: 0.5 }}>
          <Typography sx={labelSx}>Position</Typography>
          <Box sx={{ flex: 1 }}>
            <Vector3Editor value={position} onChange={handlePositionChange} />
          </Box>
          <Tooltip title="Reset position to 0">
            <IconButton size="small" onClick={() => handlePositionChange({ x: 0, y: 0, z: 0 })} sx={{ p: 0.25, ml: 0.5, color: 'text.secondary' }}>
              <RestartAlt sx={{ fontSize: 14 }} />
            </IconButton>
          </Tooltip>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center' }}>
          <Typography sx={labelSx}>Rotation</Typography>
          <Box sx={{ flex: 1 }}>
            <Vector3Editor value={rotation} onChange={handleRotationChange} />
          </Box>
          <Tooltip title="Reset rotation to 0">
            <IconButton size="small" onClick={() => handleRotationChange({ x: 0, y: 0, z: 0 })} sx={{ p: 0.25, ml: 0.5, color: 'text.secondary' }}>
              <RestartAlt sx={{ fontSize: 14 }} />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      {/* Footer */}
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', px: 1.5, py: 0.75, borderTop: '1px solid rgba(255,255,255,0.06)' }}>
        <Button size="small" onClick={closeSetPositionDialog} sx={{ fontSize: 10, textTransform: 'none', color: 'text.secondary', minWidth: 0, px: 1 }}>
          Close
        </Button>
      </Box>
    </FloatingPanel>
  );
}

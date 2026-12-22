// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { isEditableEvent } from '../rv-editable-target';
import { activeHistoryStep } from './rv-edit-target';
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Box } from '@mui/material';
import { useViewer } from '../../hooks/use-viewer';
import type { UISlot } from '../rv-ui-plugin';
import { slotEntryKeys } from './slot-entry-keys';
import { useActiveContexts, evaluateVisibilityRule, isUIElementVisible, publishUIElementRules, stageUIElementRule, useUIVisible } from './ui-context-store';
import { subscribeUIZoom, getUIZoom } from './visual-settings-store';
import { getSceneStore } from './scene/scene-store-singleton';
import { ForceConfirmDialog } from './ForceConfirmDialog';
import { ProjectCodeConsentDialog } from './ProjectCodeConsentDialog';
import { SceneTransitionOverlay } from './SceneTransitionOverlay';
import { ProjectDialogHost } from '../project/rv-project-conflict-dialog';
import { mountDragAnnouncer } from './drag-announcer';
import { deleteConfirmSnapshot, subscribeDeleteConfirm } from './delete-confirm-store';
import { HMI_SHELL_ZINDEX } from './layout-constants';
import { useMultiuser } from '../../hooks/use-multiuser';

const HintSlotHost = lazy(() => import('./HintSlotHost').then(m => ({ default: m.HintSlotHost })));

const DeleteConfirmHost = lazy(() => import('./DeleteConfirmHost'));

/** Lazy: most sessions never open the Projects dashboard (plan-372 Phase 7). */
const ProjectsDashboardHost = lazy(() =>
  import('./projects/ProjectsDashboardHost').then(m => ({ default: m.ProjectsDashboardHost })));

const MultiuserJoinDialog = lazy(() =>
  import('./MultiuserJoinDialog').then(m => ({ default: m.MultiuserJoinDialog })));

/** URL joins can request consent with the activity panel closed or hidden. */
export function MultiuserJoinDialogHost() {
  const pending = useMultiuser().pendingConfirmation;
  return pending ? <Suspense fallback={null}><MultiuserJoinDialog /></Suspense> : null;
}

interface HMIShellProps {
  children: React.ReactNode;
}

/**
 * SlotRenderer — Renders all UI plugin components registered for a given slot.
 * Use alongside (or instead of) hardcoded children in HMIShell.
 *
 * Reactive: re-renders when plugins are registered/unregistered via UIPluginRegistry.
 * Entries with a `visibilityRule` are filtered by the active UI contexts.
 * Entries WITHOUT a `visibilityRule` are ALWAYS visible (invariant).
 */
export function SlotRenderer({ slot }: { slot: UISlot }) {
  const viewer = useViewer();
  // Subscribe to registry changes so we re-render when model plugins load/unload
  useSyncExternalStore(viewer.uiRegistry.subscribe, viewer.uiRegistry.getSnapshot);
  const entries = viewer.uiRegistry.getSlotComponents(slot);
  const keys = slotEntryKeys(entries);
  const contexts = useActiveContexts();
  // Plugin-declared visibility rules are staged here (no notify during render) and published
  // after commit; a notify mid-render updated the other SlotRenderers while this one rendered.
  for (const entry of entries) {
    if (entry.visibilityId && entry.visibilityRule) stageUIElementRule(entry.visibilityId, entry.visibilityRule);
  }
  useLayoutEffect(() => { publishUIElementRules(); });

  if (entries.length === 0) return null;

  const content = (
    <>
      {entries.map((entry, i) => {

        // Entries without visibilityRule are always visible (invariant)
        if (entry.visibilityId) {
          if (!isUIElementVisible(entry.visibilityId, contexts)) return null;
        }

        if (slot === 'hint' && entry.visibilityRule && !evaluateVisibilityRule(entry.visibilityRule, contexts, entry.visibilityId)) return null;
        const Comp = entry.component;
        return <Comp key={keys[i]} viewer={viewer} />;
      })}
    </>
  );
  return slot === 'hint' ? <Suspense fallback={null}><HintSlotHost>{content}</HintSlotHost></Suspense> : content;
}

export function HMIShell({ children }: HMIShellProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const deleteConfirm = useSyncExternalStore(subscribeDeleteConfirm, deleteConfirmSnapshot);

  // plan-387: the shell's own dialog hosts are not slot entries, so no plugin
  // `modes` declaration reaches them — they get their rules here (Schicht B).
  const showForceConfirm = useUIVisible('force-confirm-dialog', { hiddenIn: ['mode:viewer'] });
  const showProjectDialogs = useUIVisible('project-dialog-host', { hiddenIn: ['mode:viewer'] });
  const showProjectsDashboard = useUIVisible('projects-dashboard', { hiddenIn: ['mode:viewer'] });

  // Apply zoom directly to DOM — avoids re-rendering the entire child tree on every slider tick.
  useEffect(() => {
    function applyZoom() {
      const el = boxRef.current;
      if (!el) return;
      const z = getUIZoom();
      el.style.zoom = z !== 1 ? String(z) : '';
    }
    applyZoom();
    return subscribeUIZoom(applyZoom);
  }, []);

  // ── Screen-reader live region for signal drags (plan-341 F12) ──────
  // One region for the whole shell, mounted for the shell's whole life: a live
  // region must already be in the DOM when its text changes, so it cannot be
  // created at drag start.
  useEffect(() => mountDragAnnouncer(), []);

  // ── Global undo/redo keyboard shortcuts ────────────────────────────
  // Ctrl/Cmd+Z      → undo
  // Ctrl/Cmd+Shift+Z OR Ctrl+Y → redo
  // Suppressed when focus is in a text input or contentEditable element
  // (so browser-default per-field undo still works).
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (isEditableEvent(e)) return;
      const meta = e.ctrlKey || e.metaKey;
      if (!meta) return;
      const sceneStore = getSceneStore();
      if (!sceneStore) return;
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault();
        if (!activeHistoryStep('undo')) void sceneStore.undo();
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        e.preventDefault();
        if (!activeHistoryStep('redo')) void sceneStore.redo();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <Box
      ref={boxRef}
      sx={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        // A stacking context: every z inside the shell orders only shell
        // surfaces; a body portal compares against this one z (window-stack.ts).
        zIndex: HMI_SHELL_ZINDEX,
        '& > *': {
          pointerEvents: 'auto',
        },
      }}
    >
      {/*
        Portal target for floating panels (FloatingPanel, DESStatsPanel, …).
        Direct child of HMIShell so panels inherit the CSS `zoom` but
        bypass the deeper Paper hierarchy. Ancestor Papers carry
        `backdrop-filter: blur(...)` from the theme (theme.ts) which per
        CSS spec creates a containing block for `position: fixed`
        descendants — so a panel rendered inside e.g. ButtonPanel's
        Paper would have its `top: 0` snapped to the Paper's top, not
        the viewport top. Portaling here gives panels HMIShell as their
        containing block, which is what the drag/clamp math assumes.

        Plain `<div>` with no styling: no transform / filter /
        backdrop-filter / will-change / contain → does not establish a
        containing block of its own.
      */}
      <div id="rv-floating-panel-root" style={{ pointerEvents: 'none' }} />
      {children}
      {/* Scene-transition mask (plan-410 F4). Mounted unconditionally and NOT as
          a plugin slot entry: the editor's exit overlay has to stay on screen
          while `_restorePreviousScene` runs — by which time the editor plugin
          and its slots are already gone. Renders null unless a transition is
          holding it. */}
      <SceneTransitionOverlay />
      {/* Signal forcing is an engineering action — no force dialog in the Viewer. */}
      {showForceConfirm && <ForceConfirmDialog />}
      {deleteConfirm && <Suspense fallback={null}><DeleteConfirmHost /></Suspense>}
      {/* Native project code needs this project's explicit consent before it
          runs (plan-718 2b.3). Mounted UNCONDITIONALLY and in every mode: the
          request denies when no host is mounted, so hiding the dialog would
          silently disable a project's code rather than ask about it. Renders
          null until a project actually carries runnable code. */}
      <ProjectCodeConsentDialog />
      <MultiuserJoinDialogHost />
      {/* Collision notices (plan-394) live as cards in the right-side messages
          slot (CollisionAlertPlugin) — no modal here anymore. */}
      {/* Project folder ↔ cache conflict prompt + the switch dirty guard (§4c/§4e).
          Renders nothing until a project raises one of the two. */}
      {showProjectDialogs && <ProjectDialogHost />}
      {/* Projects dashboard (plan-372). Lazy: most sessions never open it, and
          it pulls in the rail, the card grid and the detail pane. The Suspense
          fallback is deliberately null — the overlay simply appears a tick
          later rather than flashing a spinner over the viewport. */}
      {showProjectsDashboard && (
        <Suspense fallback={null}>
          <ProjectsDashboardHost />
        </Suspense>
      )}
    </Box>
  );
}

/**
 * Look up the floating-panel portal root. Returns null on the server
 * or before HMIShell has mounted; callers should fall back to inline
 * rendering in that case.
 */
export function getFloatingPanelRoot(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.getElementById('rv-floating-panel-root');
}

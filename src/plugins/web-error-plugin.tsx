// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * WebErrorPlugin — right-side error panel for the central ErrorStore.
 *
 * Registers a 'messages'-slot panel that lists every currently active error
 * (one TileCard per message, warning amber or error red). Clicking a card focuses + highlights
 * the faulting part in 3D. Every alarm has a separate visible row; the list
 * scrolls when there are too many cards to fit in the viewport.
 *
 * Store lifecycle: the plugin clears the ErrorStore on model switch via
 * onModelCleared (clearModel() does NOT run a per-component dispose sweep).
 */

import { useSyncExternalStore } from 'react';
import { Box } from '@mui/material';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { UISlotEntry, UISlotProps } from '../core/rv-ui-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { ErrorEntry } from '../core/engine/rv-error-store';
import { TileCard } from '../core/hmi/TileCard';
import { pulseSeverityOutline } from '../core/hmi/severity-pulse';
import { collectNodeAiContext } from '../core/hmi/search-ai-context';
import { AskAiButton } from '../core/hmi/AskAiButton';
import { useSearchDiagnosisAvailable } from './diagnose/search-diagnose-registry';

// ─── Constants (inline, glanceable) ─────────────────────────────────────

/** Format a performance.now() timestamp to a wall-clock HH:MM:SS string. */
function formatSince(since: number): string {
  // `since` is a performance timestamp (ms since navigation start); convert to a
  // wall-clock time by anchoring against the current performance/Date offset.
  const epochMs = since + (Date.now() - performance.now());
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ─── Reactive subscription to the ErrorStore ────────────────────────────

function useActiveErrors(viewer: RVViewer): ErrorEntry[] {
  const store = viewer.errorStore;
  return useSyncExternalStore(
    (cb) => store.subscribe(cb),
    () => store.getActive(),
  );
}

function AskAiAction({ viewer, error }: { viewer: RVViewer; error: ErrorEntry }) {
  const handleClick = () => {
    const path = error.node ? viewer.registry?.getPathForNode(error.node) : error.path;
    if (!path) return;
    const context = collectNodeAiContext(viewer, path);
    viewer.emit('diagnose-request', {
      nodePath: path,
      label: error.text || (error.severity === 'warning' ? 'Warning' : 'Error'),
      source: 'web-error',
      ...(context?.docHints?.length ? { docHints: context.docHints } : {}),
      ...(context?.machineContext ? { machineContext: context.machineContext } : {}),
    });
  };

  return (
    <AskAiButton onClick={handleClick} />
  );
}

// ─── Panel ──────────────────────────────────────────────────────────────

export function WebErrorPanel({ viewer }: UISlotProps) {
  const errors = useActiveErrors(viewer);
  const aiAvailable = useSearchDiagnosisAvailable();

  if (errors.length === 0) return null;

  // Frame the faulting part and pulse its outline in the severity color
  // (same alarm effect as the CAD-import showcase model, generalized in severity-pulse).
  const focusError = (error: ErrorEntry) => {
    const path = error.node ? viewer.registry?.getPathForNode(error.node) : error.path;
    if (path) pulseSeverityOutline(viewer, path, error.severity);
  };

  return (
    <Box
      data-ui-panel
      role="region"
      aria-label="Active alarms"
      sx={{
        display: 'flex', flexDirection: 'column', gap: 1,
        width: '100%', maxHeight: 'min(480px, 60vh)', overflowY: 'auto',
        pointerEvents: 'auto',
        '& > .MuiPaper-root': { flexShrink: 0 },
      }}
    >
      {errors.map((e) => {
        const path = e.node ? viewer.registry?.getPathForNode(e.node) ?? undefined : e.path;
        return (
          <TileCard
            key={e.path}
            title={e.text || (e.severity === 'warning' ? 'Warning' : 'Error')}
            subtitle={e.node?.name || (path ?? e.path).split('/').pop()}
            severity={e.severity}
            icon="warning"
            timestamp={formatSince(e.since)}
            componentPath={path}
            onAction={() => focusError(e)}
            actions={aiAvailable ? <AskAiAction viewer={viewer} error={e} /> : undefined}
          />
        );
      })}
    </Box>
  );
}

// ─── Plugin ─────────────────────────────────────────────────────────────

export class WebErrorPlugin implements RVViewerPlugin {
  readonly id = 'web-error';
  readonly slots: UISlotEntry[] = [
    { slot: 'messages', component: WebErrorPanel, order: 5 },
  ];

  /** Clear the error registry on model switch — clearModel() runs no per-component
   *  dispose sweep, so this hook is the reliable store cleanup (plan §2.7). */
  onModelCleared(viewer: RVViewer): void {
    viewer.errorStore.clear();
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { FlatNodeRowProps } from './HierarchyNodeRow';
import { createContext, type RefObject, lazy, Suspense, useCallback, useSyncExternalStore, type ComponentType } from 'react';
import { Box, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import {
  hierarchySections, loadHierarchySectionBody, subscribeHierarchySections,
  type HierarchySectionEntry, type HierarchySectionProps,
} from './hierarchy-sections';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import { FS, INK_LOW, RV_SCROLL_CLASS } from './shared-sx';

// Each registration gets its own lazy component. Sorting in a sibling preserves
// mounted state while replacing an id starts a fresh import and error boundary.
const bodies = new WeakMap<HierarchySectionEntry, ComponentType<HierarchySectionProps>>();
function lazyBody(viewer: RVViewer, entry: HierarchySectionEntry) {
  let body = bodies.get(entry);
  if (!body) {
    body = lazy(async () => ({ default: (await loadHierarchySectionBody(viewer, entry)) ?? (() => null) }));
    bodies.set(entry, body);
  }
  return body;
}

type RowActions = Pick<FlatNodeRowProps, 'onHover' | 'onDoubleClick' | 'onContextMenu'> & {
  panelRef: RefObject<HTMLElement | null>;
};

/** Reuse the panel's node gestures without sharing its Shift anchor or scroll position. */
export const HierarchyRowActions = createContext<RowActions | null>(null);

/** Separate scroll area below the hierarchy's virtualized tree (plan-2741 P1). */
export function HierarchySectionsHost({ viewer, actions }: { viewer: RVViewer; actions?: RowActions }) {
  const subscribe = useCallback((listener: () => void) => subscribeHierarchySections(viewer, listener), [viewer]);
  const read = useCallback(() => hierarchySections(viewer), [viewer]);
  const sections = useSyncExternalStore(subscribe, read, read);
  if (!sections.length) return null;
  return (
    <Box className={RV_SCROLL_CLASS} sx={{ display: 'flex', flexDirection: 'column', maxHeight: 'calc(100% - 120px)', overflow: 'auto' }}>
      {sections.map((entry) => {
        const Body = lazyBody(viewer, entry);
        return (
          <Box sx={{ display: 'flex', flexDirection: 'column', minHeight: 0 }} key={entry.id} data-testid={`hierarchy-section-${entry.id}`}>
            <LazyPanelBoundary key={entry.revision} label={entry.title}>
              <Suspense fallback={
                <Typography component="div" sx={{ fontSize: FS.label, color: INK_LOW, px: 1, py: 0.5 }}>
                  {entry.title}
                </Typography>
              }>
                <HierarchyRowActions.Provider value={actions ?? null}>
                  <Body viewer={viewer} sectionId={entry.id} />
                </HierarchyRowActions.Provider>
              </Suspense>
            </LazyPanelBoundary>
          </Box>
        );
      })}
    </Box>
  );
}

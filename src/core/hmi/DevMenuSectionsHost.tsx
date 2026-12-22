// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * DevMenuSectionsHost — renders the sections registered on the dev-menu seam
 * (`dev-menu-sections.ts`, plan-2700 P1) inside the dev toolbar popover.
 * Loaded by `DevToolbarPopover` through `React.lazy`, so neither the host nor the
 * registry is in the startup graph (ui-surfaces 10). Dev server only.
 */

import { Component, Suspense, lazy, useEffect, useSyncExternalStore, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import type { RVServeInfo } from '../rv-serve-info';
import { RV_SERVE_INFO } from '../rv-serve-info';
import {
  devMenuSections, devMenuSectionsVersion, loadDevMenuSectionBody, subscribeDevMenuSections,
  type DevMenuSectionEntry,
} from './dev-menu-sections';
import { InspectorSubheader } from './rv-inspector-blocks';
import { ERROR, FS, INK_LOW } from './shared-sx';

const EmptySection: ComponentType = () => null;

/**
 * Mounted next to a body once it has loaded: the popover was positioned for its
 * height without the body, so ask it to place itself again (MUI's Popover
 * re-positions on window resize) - otherwise the grown paper runs off the screen.
 */
function Relayout() {
  useEffect(() => { window.dispatchEvent(new Event('resize')); }, []);
  return null;
}
/** One lazy body per registered entry object (a re-registration is a new entry). */
const lazyBodies = new WeakMap<DevMenuSectionEntry, LazyExoticComponent<ComponentType>>();
/** One generation per registered entry object: a re-registration remounts its error boundary. */
const generations = new WeakMap<DevMenuSectionEntry, number>();
let generationSeq = 0;
function generationOf(entry: DevMenuSectionEntry): number {
  let g = generations.get(entry);
  if (g === undefined) { g = ++generationSeq; generations.set(entry, g); }
  return g;
}
function lazyBodyOf(entry: DevMenuSectionEntry): LazyExoticComponent<ComponentType> {
  let body = lazyBodies.get(entry);
  if (!body) {
    // A body that settles after its entry was released renders nothing.
    body = lazy(async () => ({ default: (await loadDevMenuSectionBody(entry)) ?? EmptySection }));
    lazyBodies.set(entry, body);
  }
  return body;
}

/** Keeps a failing section body from taking the whole popover down. */
class SectionBoundary extends Component<{ id: string; children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) { return { error: String((e as Error)?.message ?? e) }; }
  render() {
    if (this.state.error !== null) {
      return (
        <Typography component="div" data-testid={`dev-menu-section-error-${this.props.id}`}
          sx={{ fontSize: FS.micro, color: ERROR, px: 1, py: 0.5 }}>
          {`Section failed to load: ${this.state.error}`}
        </Typography>
      );
    }
    return this.props.children;
  }
}

/**
 * The host of the dev-menu sections: below the fixed sections, sorted by
 * `order`, keyed by id (ui-surfaces 3, 5); each body loads when the popover
 * renders it, inside its own Suspense (ui-surfaces 10). Dev server only.
 */
export function DevMenuSectionsHost({ serveInfo = RV_SERVE_INFO }: { serveInfo?: RVServeInfo | null } = {}) {
  useSyncExternalStore(subscribeDevMenuSections, devMenuSectionsVersion, devMenuSectionsVersion);
  if (serveInfo === null) return null;
  const sections = devMenuSections();
  if (sections.length === 0) return null;
  return (
    <>
      {sections.map((entry) => {
        const Body = lazyBodyOf(entry);
        return (
          <Box key={entry.id} data-testid={`dev-menu-section-${entry.id}`}>
            <InspectorSubheader>{entry.title}</InspectorSubheader>
            <SectionBoundary key={generationOf(entry)} id={entry.id}>
              <Suspense fallback={<Typography component="div" sx={{ fontSize: FS.micro, color: INK_LOW, px: 1, py: 0.5 }}>Loading…</Typography>}>
                <Body />
                <Relayout />
              </Suspense>
            </SectionBoundary>
          </Box>
        );
      })}
    </>
  );
}

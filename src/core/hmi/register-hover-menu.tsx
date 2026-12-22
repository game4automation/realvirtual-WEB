// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { lazy, Suspense } from 'react';
import type { RVViewer } from '../rv-viewer';
import type { UISlotProps } from '../rv-ui-plugin';
import { readLocalStorage } from '../rv-safe-storage';
import { hoverMenuFor, type HoverMenuEntry, type HoverMenuOptions } from './hover-menu-registry';

const Layer = lazy(() => import('./HoverMenuLayer'));
const ContextToolbar = lazy(() => import('./ContextToolbar'));
const SLOT_ID = 'object-hover-menu';
export function getHoverMenuPlacement(): 'bottom' | 'anchored' {
  let placement: 'bottom' | 'anchored' = import.meta.env.MODE === 'test' ? 'anchored' : 'bottom';
  const saved = readLocalStorage('rv-hover-menu-placement');
  if (saved === 'bottom' || saved === 'anchored') placement = saved;
  return placement;
}
function HoverMenuHost(props: UISlotProps) {
  const placement = getHoverMenuPlacement();
  return <Suspense fallback={null}>{placement === 'bottom' ? <ContextToolbar {...props} /> : <Layer {...props} />}</Suspense>;
}

/** Viewers whose overlay currently holds the host. Not "the registry was empty": a provider
 *  may also dock on `hoverMenuFor(viewer).register` directly (the PLC point name), and a
 *  wrapper call after it found size > 0 and never mounted the host (LOP #915). */
const mounted = new WeakSet<RVViewer>();

/** Call from a feature body or plugin activation; release on deactivation. */
export function registerHoverMenu(viewer: RVViewer, providerId: string, entries: readonly HoverMenuEntry[], options?: HoverMenuOptions): () => void {
  const registry = hoverMenuFor(viewer);
  const dispose = registry.register(providerId, entries, options);
  if (!mounted.has(viewer)) {
    mounted.add(viewer);
    viewer.uiRegistry.register({ id: SLOT_ID, slots: [{ slot: 'overlay', component: HoverMenuHost }] });
  }
  return () => {
    dispose();
    if (registry.size === 0 && mounted.delete(viewer)) viewer.uiRegistry.unregister(SLOT_ID);
  };
}

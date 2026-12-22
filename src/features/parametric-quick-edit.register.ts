// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 7
import type { FeatureLoader } from '../core/rv-feature-loader';
// The panel registry directly, not register-window: this stub stays thin and its only value
// import is the registry (registerWindow is the same call; feature-manifest guard).
import { registerPanelOpener } from '../core/hmi/panel-registry';
export const PARAMETRIC_QUICK_EDIT_FEATURE = 'parametric-quick-edit';
export const PARAMETRIC_PANEL = 'parametric-quick-edit';

/**
 * What the lazy body tells the thin opener about the open windows (plan-2578
 * P4): one window per family occurrence (multi-instance), addressed by that
 * occurrence's address. Absent until the body is loaded — then nothing is open.
 */
export interface ParametricWindowsView {
  /** The viewer whose window store this is. */
  readonly viewer: object;
  isOpen(address?: string): boolean;
  instances(): { target?: string; panelId: string; open?: boolean }[];
  currentPanelId(address?: string): string | undefined;
  subscribe(fn: () => void): () => void;
  /** Close the window of `address` (all without one) at once — X and Escape act in the same tick. */
  close(address?: string): void;
}
let view: ParametricWindowsView | null = null;
let offView: (() => void) | null = null;
const viewListeners = new Set<() => void>();
const notifyView = () => { for (const fn of [...viewListeners]) fn(); };

/** The body attaches its window store; the returned release detaches exactly this view. */
export function attachParametricWindowsView(v: ParametricWindowsView): () => void {
  offView?.();
  view = v;
  offView = v.subscribe(notifyView);
  notifyView();
  return () => {
    if (view !== v) return;
    offView?.(); offView = null; view = null;
    notifyView();
  };
}

/**
 * Release of the opener — thin data of the feature definition (ui-surfaces 10):
 * the feature loader that defines it owns it, and a later definition (the next
 * viewer) replaces it. It holds no viewer: it acts on `ctx.viewer` and on the
 * attached view, and the view is what a viewer's dispose releases
 * ({@link releaseParametricWindows}). Releasing the opener there could remove the
 * one a newer viewer's loader has already defined.
 */
let releaseOpener: (() => void) | null = null;

/**
 * The viewer `owner` is disposed (the body's lifecycle plugin, plugins 4): its
 * attached view goes, so nothing of that viewer stays reachable from the opener.
 * Another viewer's attached view is left alone.
 */
export function releaseParametricWindows(owner: object, detachOwnView: () => void): void {
  if (view && view.viewer !== owner) return;
  detachOwnView();
}

export function defineParametricQuickEditFeature(features: FeatureLoader): void {
  features.define({
    id: PARAMETRIC_QUICK_EDIT_FEATURE,
    label: 'Parametric quick edit',
    activation: ['component:ParametricComponent', 'command:ui.panel.open'],
    origin: 'core',
    load: () => import('./parametric-quick-edit.body'),
  });
  // A context window per family occurrence (W3, multi-instance): a toggle with
  // the same target closes that window, another target adds a window. The
  // opener stays thin (ui-surfaces 10); the open windows come from the body.
  releaseOpener?.();
  releaseOpener = registerPanelOpener(PARAMETRIC_PANEL, {
    kind: 'context',
    multiInstance: true,
    title: 'Parametric parameters',
    targetComponentType: 'realvirtual.ParametricComponent',
    isOpen: (target) => view?.isOpen(target) ?? false,
    instances: () => view?.instances() ?? [],
    currentPanelId: (target) => view?.currentPanelId(target),
    subscribe: (fn) => { viewListeners.add(fn); return () => { viewListeners.delete(fn); }; },
    setOpen: async (open, target, ctx) => {
      // Closing needs no feature load: with the body loaded the windows close at once.
      if (!open && view?.viewer === ctx.viewer) { view.close(target); return; }
      const root = ctx.viewer.currentModelRoot;
      await ctx.viewer.features.ensure(PARAMETRIC_QUICK_EDIT_FEATURE, 'command:ui.panel.open');
      const body = await import('./parametric-quick-edit.body');
      if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot) return 'The document changed while opening the panel';
      return body.setParametricPanelOpen(open, target, ctx);
    },
  });
}

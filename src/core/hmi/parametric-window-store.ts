// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { parseParametricComponent } from '../engine/rv-parametric-component';
import { parametricStoreFor } from '../editor/rv-parametric-edit-store';
import { subscribeActiveAsset } from '../editor/active-asset-store';
import { subscribeEditTarget } from './rv-edit-target';
import { parametricDocument, parametricTarget, resolveParametricAddress, parametricPlacementTitle } from './tooltip/parametric-tooltip-target';

export interface ParametricWindowTarget {
  key: string;
  panelId: string;
  document: object;
  session: object;
  address: string;
  title: string;
  focusRequest: number;
}

interface ObservableDocument {
  subscribe?: (fn: () => void) => () => void;
  getSnapshot?: () => { busy?: boolean };
}

/**
 * The instance panelId of the window for one family occurrence key (W11): fixed
 * and known BEFORE the window opens, so geometry and collapse state (start
 * layouts, `ui.panel`) land on that instance and never on a shared id.
 */
export const parametricWindowPanelId = (key: string): string => `parametric-window:${key}`;

/** Session UI only. A window never retains a node or a selection path. */
export class ParametricWindowStore {
  private windows: readonly ParametricWindowTarget[] = [];
  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private targetOffs = new Map<string, () => void>();
  private focusSequence = 0;
  private queued = false;
  private editStates = new Map<string, () => boolean>();
  constructor(private viewer: RVViewer) {}
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = (): readonly ParametricWindowTarget[] => this.windows;
  private publish(windows: readonly ParametricWindowTarget[]): void {
    this.windows = windows;
    for (const fn of this.listeners) fn();
    if (!windows.length) {
      for (const off of this.offs.splice(0)) off();
      for (const off of this.targetOffs.values()) off();
      this.targetOffs.clear();
      this.editStates.clear();
    }
  }
  open(address: string | undefined): string | void {
    if (!address?.includes('#')) return 'A family occurrence address is required';
    const node = resolveParametricAddress(this.viewer, address);
    if (!node || !parseParametricComponent(node.userData.realvirtual?.ParametricComponent).ok) return 'The family address does not resolve';
    const target = parametricTarget(this.viewer, node);
    if (!target) return 'The family has no occurrence address';
    this.refresh(false);
    const existing = this.windows.find(w => w.key === target.key);
    if (existing) {
      this.publish(this.windows.map(w => w === existing ? { ...w, focusRequest: ++this.focusSequence } : w));
      return;
    }
    const window: ParametricWindowTarget = { ...target, panelId: parametricWindowPanelId(target.key),
      title: parametricPlacementTitle(this.viewer, node), focusRequest: ++this.focusSequence };
    this.publish([...this.windows, window]);
    const doc = target.document as ObservableDocument;
    const edits = parametricStoreFor(this.viewer, node, target.document);
    this.editStates.set(window.key, () => edits.getSnapshot().busy);
    const offEdits = edits.subscribe(this.scheduleRefresh);
    const offDoc = doc.subscribe?.(this.scheduleRefresh);
    this.targetOffs.set(window.key, () => { offEdits(); offDoc?.(); this.editStates.delete(window.key); });
    if (!this.offs.length) {
      this.offs = [subscribeActiveAsset(() => this.refresh(false)), subscribeEditTarget(() => this.refresh(false)),
        ...['model-cleared', 'model-loaded', 'layout-content-added', 'layout-content-removed', 'editor-structure-changed', 'component-field-changed']
          .map(event => this.viewer.on(event, this.scheduleRefresh))];
    }
  }
  close(key?: string): void {
    if (key === undefined) { this.publish([]); return; }
    this.targetOffs.get(key)?.(); this.targetOffs.delete(key);
    this.publish(this.windows.filter(w => w.key !== key));
  }
  private scheduleRefresh = (): void => {
    if (this.queued) return;
    this.queued = true;
    // Removal events precede unregistration. Document and edit stores announce
    // completion; a busy rebuild or a pending occurrence is never a deletion.
    queueMicrotask(() => { this.queued = false; this.refresh(true); });
  };
  refresh(confirmMissing = true): void {
    const windows = this.windows.flatMap(w => {
      const sameDocument = parametricDocument(this.viewer) === w.document
        && (this.viewer.currentModelRoot ?? this.viewer) === w.session;
      if (!sameDocument) { this.targetOffs.get(w.key)?.(); this.targetOffs.delete(w.key); return []; }
      const node = resolveParametricAddress(this.viewer, w.address);
      const docBusy = (w.document as ObservableDocument).getSnapshot?.().busy;
      const verdict = !node
        ? this.viewer.registry?.resolveRefInOccurrence('', { address: w.address }) : null;
      // Resolve the shared edit store by identity even while the live node is absent.
      const busy = this.editStates.get(w.key)?.() ?? false;
      const removed = !node || node.userData.realvirtual?.ParametricComponent === undefined;
      if (confirmMissing && removed && !docBusy && !busy && verdict?.status !== 'pending') {
        this.targetOffs.get(w.key)?.(); this.targetOffs.delete(w.key); return [];
      }
      const title = node ? parametricPlacementTitle(this.viewer, node) : w.title;
      if (title !== w.title) return [{ ...w, title }];
      return [w];
    });
    if (this.windows.length) this.publish(windows); // refresh values after undo or replacement
  }
}

const stores = new WeakMap<RVViewer, ParametricWindowStore>();
export function parametricWindowsFor(viewer: RVViewer): ParametricWindowStore {
  let store = stores.get(viewer);
  if (!store) { store = new ParametricWindowStore(viewer); stores.set(viewer, store); }
  return store;
}

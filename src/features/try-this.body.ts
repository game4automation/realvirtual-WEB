// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement as h, useEffect, useSyncExternalStore } from 'react';
import { Paper, Typography, IconButton, Box } from '@mui/material';
import type { PaperProps } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import type { RVViewer } from '../core/rv-viewer';
import type { PluginContext } from '../core/rv-plugin-context';
import { BaseViewerPlugin } from '../core/rv-base-plugin';
import { normalizeShowcase } from '../core/project/rv-showcase';
import { readLocalStorage, writeLocalStorage } from '../core/rv-safe-storage';
import { useAnyStartupModalOpen } from '../core/hmi/startup-modal-coordinator';
import { ActionMenuRow } from '../core/hmi/action-group';
import { getSceneStore } from '../core/hmi/scene/scene-store-ref';
import { getProjectStore } from '../core/project/project-store';
import { useUIVisible } from '../core/hmi/ui-context-store';
import { getActiveAssetContext, subscribeActiveAsset } from '../core/editor/active-asset-store';
import { isReleased } from '../core/rv-release-gate';
import { useAnalyticsQuestionOpen } from '../core/consent-store';
import { DemoNoticePlugin } from './demo-notice';

/** Per-document presentation state; unavailable storage still remembers this session. */
export class TryThisStore {
  private listeners = new Set<() => void>();
  private sessionSeen = new Set<string>();
  private state = { key: '', texts: [] as string[], open: false };
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = () => this.state;
  private publish(next: typeof this.state) {
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const fn of this.listeners) fn();
  }
  update(key: string, texts: string[]) {
    const open = key === this.state.key ? this.state.open
      : !this.sessionSeen.has(key) && readLocalStorage(key) !== '1';
    this.publish({ key, texts, open });
  }
  shown() {
    if (!this.state.key) return;
    this.sessionSeen.add(this.state.key);
    if (!this.state.key.includes(':session:')) writeLocalStorage(this.state.key, '1');
  }
  dismiss = () => this.publish({ ...this.state, open: false });
  reopen = () => this.publish({ ...this.state, open: true });
  clear() { this.publish({ key: '', texts: [], open: false }); }
}

/** Shares take precedence over a stale project selection. Never key by model text. */
export function tryThisSeenKey(provenance: PluginContext['modelProvenance'], projectId?: string, documentId?: string): string {
  const prefix = 'rv-try-this-seen:';
  if (provenance.source.startsWith('share')) {
    const identity = provenance.trustRecordKey ?? provenance.digest;
    return identity ? prefix + 'share:' + encodeURIComponent(identity) : '';
  }
  if (projectId && documentId) return prefix + encodeURIComponent(projectId) + ':' + encodeURIComponent(documentId);
  const identity = provenance.trustRecordKey ?? provenance.digest;
  return identity ? prefix + 'share:' + encodeURIComponent(identity) : '';
}

export function TryThisCard({ store }: { store: TryThisStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // LOP #971: the analytics bar paints below the shell; wait for its answer so the card never covers it.
  const startupOpen = useAnyStartupModalOpen();
  const questionOpen = useAnalyticsQuestionOpen();
  const blocked = startupOpen || questionOpen;
  const visible = useUIVisible('try-this-card', { hiddenIn: ['mode:viewer', 'fpv', 'xr'] });
  const show = visible && !blocked && state.open && state.texts.length > 0;
  useEffect(() => { if (show) store.shown(); }, [show, state.key, store]);
  if (!show) return null;
  return h(Paper, { 'data-testid': 'try-this-card', sx: { p: 2 } } as PaperProps,
    h(Box, { sx: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
      h(Typography, { variant: 'subtitle2' }, 'Try this'),
      h(IconButton, { size: 'small', 'aria-label': 'Dismiss', title: 'Dismiss', onClick: store.dismiss }, h(CloseIcon))),
    h(Box<'ol'>, { component: 'ol', sx: { pl: 2, my: 1 } }, ...state.texts.map((text, i) => h('li', { key: i }, text))));
}
export function TryThisMenuRow({ store }: { store: TryThisStore }) {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const visible = useUIVisible('try-this-menu', { hiddenIn: ['mode:viewer'] });
  return visible && state.texts.length ? h(ActionMenuRow, { label: 'Try this', kind: 'action', onClick: store.reopen }) : null;
}

export class TryThisPlugin extends BaseViewerPlugin {
  readonly id = 'try-this';
  readonly core = true;
  readonly store = new TryThisStore();
  private generation = 0;
  onModelLoaded(): void {
    this.onModelCleared();
    const generation = this.generation;
    void this.context.whenDocumentOpened().then(({ openId }) => {
      if (generation !== this.generation || openId !== this.context.documentOpenId) return;
      const root = this.context.documentRoot();
      if (!root) return;
      const refresh = () => {
        if (generation !== this.generation || root !== this.context.documentRoot()) return;
        const block = Object.entries(root.userData.realvirtual ?? {}).find(([key]) => key.replace(/_\d+$/, '') === 'Showcase')?.[1];
        const texts = normalizeShowcase(block)?.TryThis ?? [];
        const key = tryThisSeenKey(this.context.modelProvenance, getProjectStore().getProject()?.id,
          getSceneStore()?.getSnapshot().saved?.id);
        this.store.update(key || 'rv-try-this-seen:session:' + openId, texts);
      };
      refresh();
      const scene = getSceneStore();
      if (scene) {
        this.sub(scene.subscribe(refresh));
        if (scene.document) this.sub(scene.document.subscribe(refresh));
      }
      let releaseEditor: (() => void) | undefined;
      const bindEditor = () => {
        releaseEditor?.();
        const active = getActiveAssetContext();
        releaseEditor = active?.doc.document.subscribe(refresh);
        refresh();
      };
      bindEditor();
      this.sub(subscribeActiveAsset(bindEditor));
      this.sub(() => releaseEditor?.());
      this.sub(this.context.registerUISlots([
        { slot: 'hint', component: () => h(TryThisCard, { store: this.store }), order: 100 },
        { slot: 'view-overflow', component: () => h(TryThisMenuRow, { store: this.store }), order: 100 },
      ]));
    }).catch(error => { if (generation === this.generation) console.error('Try this activation failed', error); });
  }
  onModelCleared(): void { ++this.generation; this.flushSubs(); this.store.clear(); }
  onDeactivate(): void { this.onModelCleared(); }
  onActivate(): void { this.onModelLoaded(); }
  dispose(): void { this.onModelCleared(); super.dispose(); }
}
export function activate(viewer: RVViewer): void {
  // The Showcase feature also carries the per-document demo-notice switch (not gated by Try this).
  if (!viewer.getPlugin('demo-notice')) viewer.use(new DemoNoticePlugin(), 'core');
  if (isReleased('showcase.tryThis') && !viewer.getPlugin('try-this')) viewer.use(new TryThisPlugin(), 'core');
}

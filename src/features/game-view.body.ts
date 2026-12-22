// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import { observeDocumentHistory } from '../core/facades/document-history';
import { BaseViewerPlugin } from '../core/rv-base-plugin';
import { setDocumentSound } from '../core/hmi/sound-settings-store';
import { fullBleed } from '../core/engine/rv-recording-hmi';
import { evaluateVisibilityRule, getActiveContexts, isUIElementVisible, setGameView, type MinimalShell } from '../core/hmi/ui-context-store';
import { isReleased } from '../core/rv-release-gate';
import { isMobileDevice } from '../hooks/use-mobile-layout';

const gameShell: MinimalShell = {
  recording: false,
  home: true,
  attrs: { 'data-rv-game-shell': '' },
  css: fullBleed + '.rv-orientation-gizmo{visibility:hidden !important}',
  visible(entry, operator) {
    if (!operator && entry.pluginId !== 'web-operator-panels') return false;
    const contexts = getActiveContexts();
    return (!entry.visibilityId || isUIElementVisible(entry.visibilityId, contexts))
      && (!entry.visibilityRule || evaluateVisibilityRule(entry.visibilityRule, contexts, entry.visibilityId));
  },
};

export class GameViewPlugin extends BaseViewerPlugin {
  readonly id = 'game-view';
  readonly core = true;
  private generation = 0;
  private bound?: { document: object; root: object; open: number };

  get shell() {
    return isReleased('hmi.gameView') ? gameShell : null;
  }

  isBoundTo(document: object, root: object, open: number): boolean {
    return this.bound?.document === document && this.bound.root === root && this.bound.open === open;
  }

  onModelLoaded(): void {
    this.onModelCleared();
    const generation = this.generation;
    const ctx = this.context;
    const open = ctx.documentOpenId;
    void ctx.whenSceneReady().then(() => {
      if (generation !== this.generation || ctx.documentOpenId !== open) return;
      const root = ctx.documentRoot();
      if (!root || !isReleased('hmi.gameView')) return;
      const sync = () => {
        if (generation !== this.generation || ctx.documentOpenId !== open || ctx.documentRoot() !== root) return;
        const settings = root.userData.realvirtual?.SceneSettings;
        const ui = settings?.ViewerUi;
        setDocumentSound(settings?.StartSound === 'On', this);
        setGameView(this, ui === 'Never' || (ui === 'DesktopOnly' && isMobileDevice()));
      };
      this.sub(observeDocumentHistory(ctx, doc => {
        if (generation !== this.generation || ctx.documentOpenId !== open || ctx.documentRoot() !== root) return;
        this.bound = doc ? { document: doc, root, open } : undefined;
        sync();
        return doc?.subscribe(sync);
      }));
    }).catch(error => {
      if (generation === this.generation) console.error('Document presentation failed', error);
    });
  }

  onModelCleared(): void {
    this.generation++;
    this.bound = undefined;
    this.flushSubs();
    setGameView(this, false);
    setDocumentSound(undefined, this);
  }
  onActivate(): void { this.onModelLoaded(); }
  onDeactivate(): void { this.onModelCleared(); }
  dispose(): void { this.onModelCleared(); super.dispose(); }
}

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('game-view')) viewer.use(new GameViewPlugin(), 'core');
}

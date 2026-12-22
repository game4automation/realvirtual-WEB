// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../core/rv-viewer';
import { BaseViewerPlugin } from '../core/rv-base-plugin';
import { applyWebStartLayout } from '../core/engine/rv-web-start-layout-apply';


class WebStartLayoutPlugin extends BaseViewerPlugin {
  readonly id = 'web-start-layout';
  readonly core = true;
  private pending?: AbortController;
  private appliedOpenId = 0;
  private application: Promise<void> = Promise.resolve();

  /** Boot arrival waits for the authored layout, including its camera command. */
  whenApplied(): Promise<void> { return this.application; }

  onModelLoaded(): void {
    this.pending?.abort();
    const pending = this.pending = new AbortController();
    this.application = this.context.whenDocumentOpened().then(async ({ openId }) => {
      if (pending.signal.aborted || openId !== this.context.documentOpenId || this.appliedOpenId === openId) return;
      this.appliedOpenId = openId;
      await applyWebStartLayout({ viewer: this.context, openId, signal: pending.signal });
    }).catch(error => { if (!pending.signal.aborted) console.error('Start layout failed', error); });
  }

  onModelCleared(): void { this.pending?.abort(); this.flushSubs(); }
  onDeactivate(): void { this.onModelCleared(); }
  onActivate(): void { this.onModelLoaded(); }
  dispose(): void { this.onModelCleared(); super.dispose(); }
}

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('web-start-layout')) viewer.use(new WebStartLayoutPlugin(), 'core');
}

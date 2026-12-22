// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { BaseViewerPlugin } from '../core/rv-base-plugin';
import { normalizeShowcase } from '../core/project/rv-showcase';
import { getSceneStore } from '../core/hmi/scene/scene-store-ref';

/** Body class that hides the public-demo notice (#rv-demo-notice, CSS in index.html). */
export const HIDE_DEMO_NOTICE_CLASS = 'rv-hide-demo-notice';

/** True when the open document's root Showcase asks to hide the demo notice
 * (contract-files-models rule 8 amendment 2026-12-20). Only the document root counts,
 * so a placed document never hides the notice of its host. */
export function documentHidesDemoNotice(root: Object3D | null): boolean {
  if (!root) return false;
  const block = Object.entries(root.userData.realvirtual ?? {}).find(([key]) => key.replace(/_\d+$/, '') === 'Showcase')?.[1];
  return normalizeShowcase(block)?.HideDemoNotice === true;
}

export function setDemoNoticeHidden(hidden: boolean): void {
  if (typeof document === 'undefined' || !document.body) return;
  document.body.classList.toggle(HIDE_DEMO_NOTICE_CLASS, hidden);
}

/** Sets the body class while a document with Showcase.HideDemoNotice is open and removes it
 * on every document change or unload. The notice itself exists only in the demo build. */
export class DemoNoticePlugin extends BaseViewerPlugin {
  readonly id = 'demo-notice';
  readonly core = true;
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
        setDemoNoticeHidden(documentHidesDemoNotice(root));
      };
      refresh();
      const scene = getSceneStore();
      if (scene) {
        this.sub(scene.subscribe(refresh));
        if (scene.document) this.sub(scene.document.subscribe(refresh));
      }
    }).catch(error => { if (generation === this.generation) console.error('Demo notice activation failed', error); });
  }
  onModelCleared(): void { ++this.generation; this.flushSubs(); setDemoNoticeHidden(false); }
  onDeactivate(): void { this.onModelCleared(); }
  onActivate(): void { this.onModelLoaded(); }
  dispose(): void { this.onModelCleared(); super.dispose(); }
}

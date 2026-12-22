// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Scene stores by viewer, with a current store for the page UI.
 *
 * The SceneStore is created once in main.ts after the planner plugin is
 * registered, then read by TopBar and any other UI that needs to dispatch
 * scene loads. A singleton avoids prop-drilling through the React tree.
 */

import type { RVViewer } from '../../rv-viewer';
import { SceneStore } from './scene-store';
import { installPlannerDocumentView } from './scene-document-view';
import { installSceneBindAdmission } from './scene-bind-admission';

import { viewerSceneStores } from '../../rv-viewer-scene-stores';
import { setSceneStore } from './scene-store-ref';
export { getSceneStore } from './scene-store-ref';

export function initSceneStore(viewer: RVViewer): SceneStore {
  const existing = viewerSceneStores.get(viewer);
  const store = existing ?? new SceneStore(viewer);
  setSceneStore(store);
  if (!existing) {
    // The scene half of the document-view seam (plan-709 §2.1.1). Installed
    // with the store rather than from a UI file: the card may mount and
    // unmount at any time, and a seam that only existed while something was
    // watching it would report nothing to the next thing that looks.
    installPlannerDocumentView(viewer, store);
  }
  installSceneBindAdmission(viewer, store);
  return store;
}

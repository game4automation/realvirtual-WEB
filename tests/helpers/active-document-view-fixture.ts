// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { ActiveDocumentView } from '../../src/core/editor/active-document-view';
import { USD_PROVIDER_ID } from '../../src/plugins/usd-live-link/UsdToolMenu';

/** HMI document shape: GLB capability plus the bound non-GLB provider exports. */
export function createHmiActiveDocumentView(): ActiveDocumentView {
  return {
    name: 'Test scene',
    crumbs: [{
      index: 0, label: 'Test scene', occurrence: '', referenceNodeId: null,
      dirty: false, stale: false, current: true,
    }],
    dirty: false,
    busy: false,
    stackDirty: false,
    stale: false,
    saveVerb: 'save',
    sourceMode: 'hmi',
    actions: {
      save: async () => ({ status: 'no-op' }),
      // Keep this capability: it makes withLibraryCopyPolicy allocate a new view.
      exportGlb: {
        fileName: 'Test scene.glb',
        estimate: async () => null,
        run: async () => new Uint8Array(),
      },
      exports: [{
        id: USD_PROVIDER_ID,
        label: 'Export USD…',
        modes: () => [{
          id: 'standalone', label: 'Complete scene (.usdz)',
          fileName: 'Test scene.usdz', mime: 'model/vnd.usdz+zip',
        }],
        run: async () => ({
          bytes: new Uint8Array(), fileName: 'Test scene.usdz',
          mime: 'model/vnd.usdz+zip', stats: {},
        }),
      }],
    },
  };
}

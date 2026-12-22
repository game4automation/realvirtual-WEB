// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';

/** Viewer disposal, a replaced/withdrawn declaration or changed user intent expires this install attempt.
 * Capture the loading row: unrelated feature activations preserve its identity. */
export function pluginActivationCurrent(viewer: RVViewer, id: string): () => boolean {
  const features = viewer.features;
  const row = features.statuses().find(status => status.id === id);
  return () => !viewer.isDisposed && !!row && viewer.features === features && features.statuses().includes(row)
    && !viewer.isPluginUserDisabled(id);
}

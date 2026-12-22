// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2510: the inspector's field write, as a leaf. Code outside the property inspector panel
// (the display-wall inspector, which is registered at startup) writes fields the same way; it
// imports this module, never the panel, so the panel stays an on-demand chunk.

import type { RVViewer } from '../rv-viewer';
import type { RvExtrasEditorPlugin } from './rv-extras-editor';
import { applyLiveEdit } from './rv-value-resolver';
import { getActivePersistenceTarget } from './rv-edit-target';
import { isGeometryRecipeField } from '../editor/rv-geometry-recipe';

export function updateInspectorField(
  plugin: Pick<RvExtrasEditorPlugin, 'updateOverlayField'>,
  viewer: RVViewer,
  nodePath: string,
  componentType: string,
  fieldName: string,
  value: unknown,
  apply: typeof applyLiveEdit = applyLiveEdit,
  onSettled?: (write: Promise<void>) => void,
): boolean {
  const accepted = plugin.updateOverlayField(nodePath, componentType, fieldName, value, onSettled);
  if (accepted && !onSettled && !isGeometryRecipeField(componentType, fieldName) && getActivePersistenceTarget() !== 'variant') {
    apply(viewer, nodePath, componentType, fieldName, value);
  }
  return accepted;
}

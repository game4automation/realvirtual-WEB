// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { debug } from '../engine/rv-debug';

/** Scene-side view the model-root helpers need: the scene's direct children. */
interface SceneLike { children: readonly Object3D[] }

/**
 * Count the model roots (`userData._rvModelRoot`) hanging directly in the scene. More than one means a
 * superseded load left its subtree behind (plan-442); dev builds log it with the given context.
 */
export function countModelRoots(scene: SceneLike, context: string): number {
  let count = 0;
  for (const child of scene.children) {
    if (child.userData?._rvModelRoot) count++;
  }
  if (count > 1 && import.meta.env.DEV) {
    debug('loader', `[viewer] ${count} model roots in the scene after ${context} — `
      + 'a superseded load left its subtree behind (plan-442).');
  }
  return count;
}

/** The current model plus every model root found directly in the scene. */
export function modelRootsOnScene(scene: SceneLike, currentModel: Object3D | null | undefined): Set<Object3D> {
  const roots = new Set<Object3D>();
  if (currentModel) roots.add(currentModel);
  for (const child of scene.children) {
    if (child.userData?._rvModelRoot) roots.add(child);
  }
  return roots;
}

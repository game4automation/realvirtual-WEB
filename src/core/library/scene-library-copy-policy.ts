// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { getAssetReference } from '../engine/rv-asset-reference';
import { onlineLibraryCopyRefusal } from './library-copy-policy';

/** One refusal for exports that would copy hosted placement geometry, including nested placements. */
export function sceneOnlineLibraryCopyRefusal(root: Object3D | null | undefined): string | null {
  let refusal: string | null = null;
  root?.traverse(node => {
    if (!refusal) refusal = onlineLibraryCopyRefusal(getAssetReference(node));
  });
  return refusal;
}

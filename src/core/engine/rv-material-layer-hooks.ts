// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Material, Mesh } from 'three';

type Materials = Material | Material[];
/** Identity until a display layer is loaded; existing scrollers see later installation. */
export const materialLayers = {
  base: (material: Material): Material => material,
  bases: (materials: Materials): Materials => materials,
  live: (materials: Materials): Materials => materials,
  beforeOwner: (_mesh: Mesh): void => {},
};

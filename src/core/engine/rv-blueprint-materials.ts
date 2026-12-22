// SPDX-License-Identifier: AGPL-3.0-only
import type { Material, Object3D, Texture } from 'three';

export interface BlueprintMaterials {
  bindings: { Name: string; ContentHash: string }[];
  materials: Map<string, Material>;
  textures: Texture[];
  missing: string[];
  dispose(): void;
}
type Resolver = (family: Object3D, bindings: BlueprintMaterials['bindings'], refresh: boolean, scope: Object3D) => Promise<BlueprintMaterials>;
let resolver: Resolver | undefined;
/** Installed only by the optional blueprint feature; no library reaches startup. */
export function registerBlueprintMaterialResolver(value: Resolver): void { resolver = value; }
export async function resolveBlueprintMaterials(family: Object3D, bindings: BlueprintMaterials['bindings'], refresh = false, scope = family): Promise<BlueprintMaterials | undefined> {
  return resolver?.(family, bindings, refresh, scope);
}

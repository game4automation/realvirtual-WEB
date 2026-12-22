// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Material, Mesh } from 'three';
import { materialLayers } from './rv-material-layer-hooks';

/** Display-only layers must not become another material owner's authored state.
 * Weak identities survive disposal: a late owner can still return an old clone.
 * Nothing is stamped on materials, serialized, or inherited by Material.clone(). */
const bases = new WeakMap<Material, Material>();
const released = new WeakSet<Material>();

interface MaterialLayerOwner { releaseMaterialOn(mesh: Mesh): void }
const owners = new WeakMap<Mesh, MaterialLayerOwner>();

export function materialLayerOwner(mesh: Mesh): MaterialLayerOwner | undefined {
  return owners.get(mesh);
}

/** A new owner captures the underlying material only after the old layer releases it. */
export function claimMaterialLayer(mesh: Mesh, owner: MaterialLayerOwner): void {
  const previous = owners.get(mesh);
  if (previous === owner) return;
  previous?.releaseMaterialOn(mesh);
  owners.set(mesh, owner);
}

export function releaseMaterialLayer(mesh: Mesh, owner: MaterialLayerOwner): void {
  if (owners.get(mesh) === owner) owners.delete(mesh);
}

export function registerMaterialBase(clone: Material, base: Material): void {
  bases.set(clone, base);
}

export function releaseMaterialBase(clone: Material): void {
  released.add(clone);
}

export function materialBase(material: Material): Material {
  let base: Material | undefined;
  while ((base = bases.get(material))) material = base;
  return material;
}

/** Preserve array identity when no display layer needs removing. */
export function materialBases(material: Material | Material[]): Material | Material[] {
  if (!Array.isArray(material)) return materialBase(material);
  return material.some((m) => materialBase(m) !== m) ? material.map(materialBase) : material;
}

/** An asynchronous export must not bring a disposed optical layer back to life. */
export function liveMaterials(material: Material | Material[]): Material | Material[] {
  const live = (m: Material): Material => released.has(m) ? materialBase(m) : m;
  if (!Array.isArray(material)) return live(material);
  return material.some((m) => live(m) !== m) ? material.map(live) : material;
}

Object.assign(materialLayers, {
  base: materialBase, bases: materialBases, live: liveMaterials,
  beforeOwner: (mesh: Mesh): void => { owners.get(mesh)?.releaseMaterialOn(mesh); },
});

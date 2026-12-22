// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

/**
 * plan-2480 R1-2 — the Unity `Sign.Size` a loaded node carried before the load migration
 * (`migrateComponentValues`, rv-scene-loader.ts) replaced it by `SizeMm`. Kept per node and
 * NOT in `userData`, so no save can write it back; `RVSign.init` reads it for
 * `sign-size-mismatch`. Its own module so the lazy `rv-sign` does not import the loader.
 */
const unitySignSizes = new WeakMap<Object3D, number>();

/** Records the Unity `Size` of a sign node (first value wins). */
export function rememberUnitySignSize(node: Object3D, size: number): void {
  if (!unitySignSizes.has(node)) unitySignSizes.set(node, size);
}

/** The Unity `Size` a loaded sign node carried before the migration (undefined when none). */
export function unitySignSizeOf(node: Object3D): number | undefined {
  return unitySignSizes.get(node);
}

/**
 * Drops the remembered Unity `Size` of a node: once the web writes `SizeMm` (and the node scale
 * that represents it, plan-2480 R2-12) the Unity value no longer describes the sign, so a
 * rebuilt component must not report `sign-size-mismatch` against it.
 */
export function forgetUnitySignSize(node: Object3D): void {
  unitySignSizes.delete(node);
}

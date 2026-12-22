// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sign.ts — `Sign` (plan-2480), the web counterpart of the Unity component
 * `Packages/io.realvirtual.starter/Runtime/Modules/Signs/Sign.cs`.
 *
 * A safety sign is a square pictogram quad whose picture is its material, so a saved
 * sign shows without any catalogue. Two storage forms:
 *  - Unity export: the quad mesh sits on the sign node itself, its uniform scale is the
 *    edge length (`Size × 0.5` m). Nothing is regenerated and no `_Shape` is ever
 *    created for it (R2-1, R2-12).
 *  - realvirtual WEB: the quad is the generated child `_Shape` (the `Primitive` recipe
 *    pattern); its writer lives in the commercial editor and is not part of this module.
 *
 * Fields: `SignIndex`, `SignName` (Unity names) and the web-only `SizeMm` (mm), which
 * replaces the Unity `Size` (contract component-model 9, exception C2). The value
 * migration `Size` → `SizeMm` runs in the loader (`migrateComponentValues`); this
 * component only reports `sign-size-mismatch` for a Unity sign whose node scale does
 * not match its `Size` (R1-2) — after the init, when the node path is final.
 *
 * Loaded on demand (plugins 9): imported only by the feature body `src/features/sign.body.ts`
 * and the embed's lazy core list. Schema and bake capabilities (`claimsNode`, `merge`,
 * `select`, the geometry recipe) are registered EAGERLY in rv-scene-loader.ts; importing
 * this module registers only the factory. No runtime behaviour beyond the check above.
 */

import type { Object3D } from 'three';
import { getRegisteredFactories, loadSchemaFromSpec, registerComponent, type ComponentSchema, type RVComponent } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { unitySignSizeOf } from './rv-sign-unity-size';
import { clearProblem, reportProblem } from '../hmi/problems-store';

/** The extras key / registry type of the component. */
export const SIGN_TYPE = 'Sign';
/** Problems-panel code: a Unity sign whose node scale disagrees with its `Size` by more than 1 mm. */
export const SIGN_SIZE_MISMATCH_CODE = 'sign-size-mismatch';
/** Edge length in mm of Unity `Size` 1 (`SizeMm = Size × 500`). */
export const SIGN_MM_PER_UNITY_SIZE = 500;
/** Tolerance of the mismatch check in mm. */
const MISMATCH_TOLERANCE_MM = 1;
/** The generated child of a web sign (the recipe's `childName`, rv-scene-loader.ts registration). */
const SHAPE_CHILD = '_Shape';

/** A safety sign on a surface: name, catalogue index and edge length in mm. */
export class RVSign implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec(SIGN_TYPE);

  isOwner = true;
  SignIndex = 0; //!< Index of the sign in the sign catalogue
  SignName = ''; //!< Catalogue name of the sign, e.g. danger-high-voltage
  SizeMm = 500; //!< Edge length of the square sign in millimetres
  private problemId: string | null = null;

  constructor(readonly node: Object3D) {}

  //! Checks a Unity sign's node scale against its migrated `Size`; nothing else to set up.
  init(): void {
    this.checkUnitySize();
  }

  //! Retires the mismatch problem of this node.
  dispose(): void {
    if (this.problemId) clearProblem(this.problemId);
    this.problemId = null;
  }

  /** R1-2: only the Unity form (mesh on the node, no `_Shape`) has its size in the node scale. */
  private checkUnitySize(): void {
    const size = unitySignSizeOf(this.node);
    if (size === undefined || this.node.children.some(child => child.name === SHAPE_CHILD)) return;
    const expectedMm = size * SIGN_MM_PER_UNITY_SIZE;
    const { x, y, z } = this.node.scale;
    const deviation = Math.max(Math.abs(x * 1000 - expectedMm), Math.abs(y * 1000 - expectedMm), Math.abs(z * 1000 - expectedMm));
    if (deviation <= MISMATCH_TOLERANCE_MM) return;
    const nodePath = NodeRegistry.computeNodePath(this.node);
    this.problemId = `${SIGN_SIZE_MISMATCH_CODE}:${nodePath}`;
    reportProblem({
      id: this.problemId,
      severity: 'warning',
      code: SIGN_SIZE_MISMATCH_CODE,
      componentType: SIGN_TYPE,
      title: `Sign "${this.node.name}" is shown at a different size than its Size says`,
      detail: `The Unity field Size ${size} means an edge length of ${expectedMm} mm (SizeMm), but the node scale `
        + `(${x}, ${y}, ${z}) draws ${(x * 1000).toFixed(1)} mm. The sign is shown as drawn; SizeMm is ${expectedMm} mm.`,
      nodePath,
    });
  }
}

/** Registers the factory (feature body, embed, tests). Idempotent against the live registry. */
export function registerSignComponent(): void {
  if (getRegisteredFactories().has(SIGN_TYPE)) return;
  // Factory only: schema and capabilities are registered eagerly in rv-scene-loader.ts
  // (like DriveTextureScrolling), so a declaration here would be a second, competing source.
  registerComponent({ type: SIGN_TYPE, displayName: 'Sign', schema: RVSign.schema, create: node => new RVSign(node) });
}

registerSignComponent();
